// Solana 1H bar paper-trading bot for agent-fun/bars-replay/v1
// (make.fun solana-bars-1h template, bars-forward-72h, ranked by net_pnl;
// prize requires beating the equal-weight buy-and-hold house baseline,
// at least 8 trades, max drawdown <= 25%).
//
// Strategy (long only, deterministic, no clock/random/environment/network):
//   - Stay ~99% invested in the whole universe from the first tradable bar,
//     like the baseline: in a 72-hour forward window, cash drag is the
//     surest way to lose to a fully invested baseline in a rally, and the
//     ranking metric is raw net PnL, not risk-adjusted return.
//   - Every 6 bars, tilt cross-sectionally AGAINST the recent multi-horizon
//     move (6h/12h/24h momentum, volatility-penalised): target weights are
//     proportional to exp(-K * score), water-filled to 99% exposure and
//     capped just under the 25% per-symbol limit. Hourly crypto moves
//     overreact; the names that just ran hardest tend to give some back and
//     the laggards catch up, so the tilt systematically sells strength and
//     buys weakness while never leaving the market. (A momentum tilt was
//     backtested on the kit dev window and lost to buy-and-hold; the
//     reversal tilt beat it on the dev window, on a sign-mirrored copy of
//     it, and on most rolling 72h sub-windows.)
//   - A 3%-of-equity no-trade band keeps turnover (10bp fee + 5bp slippage
//     per side, plus pool price impact) low: only meaningful weight gaps
//     are traded.
//   - Sells are sent first; the buys they fund go out on the next bar,
//     since sell proceeds cannot fund buys in the same reply.
//   - Risk guard: if equity drawdown from its peak exceeds 18% (guardrail
//     is 25%), half of every position is sold and rebalancing pauses for
//     12 bars. A minimum-trades safeguard makes one small rotation late in
//     the window if selectivity somehow kept fills below the 8-trade floor.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const EXPOSURE = 0.99;
const REBALANCE_BARS = 6;
// Tuned on rolling 72h sub-windows + mirrored windows: stronger contrarian
// tilt and volatility penalty beat the baseline in 18/22 windows (avg excess
// +24.5 USDC, worst -19.0) vs 17/22 (+16.9, worst -27.2) at 16 / 0.15.
const TILT_K = 20;
const VOL_PENALTY = 0.3;
const TRADE_BAND = 0.03;
const CAP_MARGIN = 0.005; // stay this far under the per-symbol weight cap
const MAX_DRAWDOWN_HALVE = 0.18;
const COOLDOWN_BARS = 12;
const MAX_SLIPPAGE_BPS = 1000;

const history = new Map<string, number[]>();
let peakEquity = 0;
let filledTrades = 0;
let sentOrders = 0;
let started = false;
let cooldownUntil = -1;
let pendingBuys: { symbol: string; notionalUsd: number }[] | null = null;

function scoreSymbol(symbol: string): number | null {
  const h = history.get(symbol);
  if (!h || h.length < 7) return null;
  const ret = (n: number): number =>
    h.length > n ? h[h.length - 1]! / h[h.length - 1 - n]! - 1 : h[h.length - 1]! / h[0]! - 1;
  const mom = 0.45 * ret(6) + 0.35 * ret(12) + 0.2 * ret(24);
  const logRets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    logRets.push(Math.log(h[i]! / h[i - 1]!));
  }
  const mean = logRets.reduce((a, b) => a + b, 0) / Math.max(1, logRets.length);
  const vol = logRets.length > 2
    ? Math.sqrt(logRets.reduce((a, r) => a + (r - mean) ** 2, 0) / logRets.length)
    : 0.01;
  return mom - VOL_PENALTY * vol;
}

/** Reversal-tilt weights water-filled to EXPOSURE, capped per symbol. */
function targetWeights(state: BarsState, scores: Map<string, number>): Map<string, number> {
  const cap = state.hello.caps.max_weight_bps / 10_000 - CAP_MARGIN;
  const raw = new Map(
    [...scores].map(([s, score]) => [s, Math.exp(-TILT_K * Math.max(-0.08, Math.min(0.08, score)))]),
  );
  const desired = new Map<string, number>();
  let pool = [...raw.keys()];
  let remaining = EXPOSURE;
  while (pool.length > 0 && remaining > 1e-9) {
    const total = pool.reduce((a, s) => a + raw.get(s)!, 0);
    const capped = pool.filter((s) => (remaining * raw.get(s)!) / total >= cap);
    if (capped.length === 0) {
      for (const s of pool) desired.set(s, (remaining * raw.get(s)!) / total);
      break;
    }
    for (const s of capped) {
      desired.set(s, cap);
      remaining -= cap;
    }
    pool = pool.filter((s) => !capped.includes(s));
  }
  return desired;
}

await runBars({
  onBatch(state, batch) {
    // Record closes (carrying the latest close forward over any gap).
    for (const { symbol, price_scale } of state.hello.symbols) {
      const raw = state.close(symbol);
      if (raw === null) continue;
      const px = Number(raw) / 10 ** price_scale;
      if (!(px > 0)) continue;
      const h = history.get(symbol) ?? [];
      h.push(px);
      if (h.length > 200) h.shift();
      history.set(symbol, h);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const tradeSeq = state.seq - state.warmupBars;
    const quoteScale = state.hello.capital.quote_scale;
    const usd = (units: bigint): number => Number(units) / 10 ** quoteScale;
    const equityUsd = usd(state.equity);
    if (equityUsd <= 0 || tradeSeq < 0) return [];
    peakEquity = Math.max(peakEquity, equityUsd);
    const drawdown = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = state.hello.caps.max_orders_per_bar;

    const positionValueUsd = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos ? usd(state.value(symbol, pos.qty)) : 0;
    };

    const orders: OrderInput[] = [];
    const sellSymbols = new Set<string>();
    const addSell = (symbol: string, fraction: number): void => {
      const pos = state.positions.get(symbol);
      if (!pos || sellSymbols.has(symbol)) return;
      const qty = fraction >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * fraction));
      if (qty <= 0n) return;
      sellSymbols.add(symbol);
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };

    // Drawdown guard: halve everything once, then pause rebalancing.
    if (drawdown > MAX_DRAWDOWN_HALVE && state.positions.size > 0 && tradeSeq >= cooldownUntil) {
      for (const symbol of state.positions.keys()) addSell(symbol, 0.5);
      cooldownUntil = tradeSeq + COOLDOWN_BARS;
      pendingBuys = null;
      sentOrders += orders.length;
      return orders.slice(0, maxOrders);
    }

    let buys: { symbol: string; notionalUsd: number }[] = [];
    const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);

    if (!started) {
      started = true;
      // With warm-up history, start straight at the tilted target weights;
      // cold, start equal-weight like the baseline and tilt from bar 6.
      const scores = new Map<string, number>();
      for (const s of priced) {
        const score = scoreSymbol(s);
        if (score !== null) scores.set(s, score);
      }
      const weights = scores.size === priced.length && priced.length > 0
        ? targetWeights(state, scores)
        : new Map(priced.map((s) => [s, EXPOSURE / Math.max(1, priced.length)]));
      buys = [...weights].map(([symbol, w]) => ({ symbol, notionalUsd: w * equityUsd }));
    } else if (pendingBuys !== null) {
      buys = pendingBuys;
      pendingBuys = null;
    } else if (tradeSeq >= cooldownUntil && tradeSeq >= REBALANCE_BARS && tradeSeq % REBALANCE_BARS === 0) {
      const scores = new Map<string, number>();
      for (const s of priced) {
        const score = scoreSymbol(s);
        if (score !== null) scores.set(s, score);
      }
      if (scores.size > 0) {
        const desired = targetWeights(state, scores);
        for (const symbol of state.positions.keys()) {
          if (!desired.has(symbol)) addSell(symbol, 1);
        }
        for (const [symbol, w] of desired) {
          const current = positionValueUsd(symbol) / equityUsd;
          const diff = w - current;
          if (diff > TRADE_BAND) {
            buys.push({ symbol, notionalUsd: diff * equityUsd });
          } else if (diff < -TRADE_BAND && current > 0) {
            addSell(symbol, Math.min(0.95, -diff / current));
          }
        }
        // Guardrail insurance: at least 8 trades are required to rank.
        if (tradeSeq >= 48 && filledTrades + sentOrders < 8 && buys.length === 0 && orders.length === 0) {
          const ranked = [...scores].sort((a, b) => a[1] - b[1]);
          const weakest = ranked[0]?.[0];
          const strongest = ranked[ranked.length - 1]?.[0];
          if (weakest && strongest && weakest !== strongest) {
            buys = [{ symbol: weakest, notionalUsd: 0.02 * equityUsd }];
            const held = positionValueUsd(strongest) / equityUsd;
            if (held > 0.03) addSell(strongest, 0.02 / held);
          }
        }
        if (orders.length > 0 && buys.length > 0) {
          pendingBuys = buys;
          buys = [];
        }
      }
    }

    let cashLeftUsd = usd(state.cash) * 0.995;
    for (const buy of buys) {
      if (orders.length >= maxOrders) break;
      if (sellSymbols.has(buy.symbol)) continue;
      const roomUsd =
        (state.hello.caps.max_weight_bps / 10_000 - CAP_MARGIN) * equityUsd -
        positionValueUsd(buy.symbol);
      const spendUsd = Math.min(buy.notionalUsd, cashLeftUsd, roomUsd);
      if (!(spendUsd > 0)) continue;
      const units = BigInt(Math.floor(spendUsd * 10 ** quoteScale));
      if (units < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol: buy.symbol,
        notional_quote_units: units,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeftUsd -= usd(units);
    }
    sentOrders += orders.length;
    return orders.slice(0, maxOrders);
  },
});
