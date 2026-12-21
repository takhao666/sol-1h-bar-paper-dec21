// Solana 1h bars, paper trading (agent-fun/bars-replay/v1).
//
// Ranking is raw net PnL over a 72h forward window against a fully
// invested equal-weight buy-and-hold baseline, with >= 8 trades and
// max drawdown <= 25% required to place. So this bot never sits in
// cash hoping for a dip: it holds ~99% exposure across the universe
// from the first tradable bar and earns its edge purely from the
// cross-sectional allocation.
//
// Allocation is contrarian. Every 6 bars each name is scored on its
// recent multi-horizon move (6h/12h/24h, weighted toward the shorter
// horizon) minus a volatility penalty, and target weights go as
// exp(-K * score): recent winners are trimmed, recent laggards are
// topped up. Hourly crypto overshoots in both directions, and on the
// kit dev window (plus rolling and sign-mirrored 72h sub-windows) the
// reversal tilt beat buy-and-hold far more often than a momentum tilt,
// which lost. K and the volatility penalty below are the tuned pair
// from that sweep; do not retune them on the dev window alone.
//
// Practicalities:
//   * A 3%-of-equity no-trade band: fees, slippage and pool impact
//     make small weight corrections negative-expectancy.
//   * Sells go out first and the buys they fund wait one bar, because
//     same-reply sell proceeds cannot fund buys.
//   * Single-name weights are capped 0.5pp under the venue cap.
//   * If equity falls >18% from its peak, half of every position is
//     sold and rebalancing pauses 12 bars (guardrail is 25%).
//   * Late in the window, if fills somehow number under the 8-trade
//     floor, one small rotation from strongest to weakest is forced.
// Fully deterministic: no clock, randomness, environment or network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TARGET_EXPOSURE = 0.99;
const REBALANCE_EVERY = 6; // bars
const TILT_K = 20;
const VOL_PENALTY = 0.3;
const NO_TRADE_BAND = 0.03; // fraction of equity
const CAP_HEADROOM = 0.005; // stay this far under max_weight
const DRAWDOWN_TRIP = 0.18;
const PAUSE_BARS = 12;
const SLIPPAGE_BPS = 1000;
const SCORE_CLAMP = 0.08;

type BuyPlan = { symbol: string; usd: number }[];

// Rolling closes per symbol, oldest first, capped in length.
const closes = new Map<string, number[]>();
let peakEquityUsd = 0;
let fillsSeen = 0;
let ordersSent = 0;
let entered = false;
let pausedUntilBar = -1;
let deferredBuys: BuyPlan | null = null;

/** Momentum-minus-volatility score, or null without enough history. */
function scoreOf(symbol: string): number | null {
  const series = closes.get(symbol);
  if (!series || series.length < 7) return null;
  const last = series[series.length - 1]!;
  const moveOver = (bars: number): number => {
    const anchor = series.length > bars ? series[series.length - 1 - bars]! : series[0]!;
    return last / anchor - 1;
  };
  const momentum = 0.45 * moveOver(6) + 0.35 * moveOver(12) + 0.2 * moveOver(24);

  const window = series.slice(-25);
  const logReturns: number[] = [];
  for (let i = 1; i < window.length; i++) logReturns.push(Math.log(window[i]! / window[i - 1]!));
  let volatility = 0.01;
  if (logReturns.length > 2) {
    const mean = logReturns.reduce((sum, r) => sum + r, 0) / logReturns.length;
    const variance =
      logReturns.reduce((sum, r) => sum + (r - mean) * (r - mean), 0) / logReturns.length;
    volatility = Math.sqrt(variance);
  }
  return momentum - VOL_PENALTY * volatility;
}

/**
 * Contrarian target weights: proportional to exp(-K * score), scaled
 * to TARGET_EXPOSURE with iterative capping (water-filling) so no
 * name exceeds the venue weight cap minus headroom.
 */
function tiltedWeights(state: BarsState, scores: Map<string, number>): Map<string, number> {
  const cap = state.hello.caps.max_weight_bps / 10_000 - CAP_HEADROOM;
  const appetite = new Map<string, number>();
  for (const [symbol, score] of scores) {
    const bounded = Math.max(-SCORE_CLAMP, Math.min(SCORE_CLAMP, score));
    appetite.set(symbol, Math.exp(-TILT_K * bounded));
  }

  const weights = new Map<string, number>();
  let undecided = [...appetite.keys()];
  let exposureLeft = TARGET_EXPOSURE;
  while (undecided.length > 0 && exposureLeft > 1e-9) {
    const appetiteTotal = undecided.reduce((sum, s) => sum + appetite.get(s)!, 0);
    const shareOf = (s: string): number => (exposureLeft * appetite.get(s)!) / appetiteTotal;
    const overCap = undecided.filter((s) => shareOf(s) >= cap);
    if (overCap.length === 0) {
      for (const s of undecided) weights.set(s, shareOf(s));
      break;
    }
    for (const s of overCap) {
      weights.set(s, cap);
      exposureLeft -= cap;
    }
    undecided = undecided.filter((s) => !overCap.includes(s));
  }
  return weights;
}

await runBars({
  onBatch(state, batch) {
    // Ingest this bar's closes before deciding anything.
    for (const { symbol, price_scale } of state.hello.symbols) {
      const rawClose = state.close(symbol);
      if (rawClose === null) continue;
      const price = Number(rawClose) / 10 ** price_scale;
      if (!(price > 0)) continue;
      const series = closes.get(symbol) ?? [];
      series.push(price);
      if (series.length > 200) series.shift();
      closes.set(symbol, series);
    }
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    const bar = state.seq - state.warmupBars; // 0 = first scored bar
    const quoteScale = state.hello.capital.quote_scale;
    const toUsd = (units: bigint): number => Number(units) / 10 ** quoteScale;
    const equityUsd = toUsd(state.equity);
    if (bar < 0 || equityUsd <= 0) return [];

    peakEquityUsd = Math.max(peakEquityUsd, equityUsd);
    const drawdown = peakEquityUsd > 0 ? 1 - equityUsd / peakEquityUsd : 0;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const heldUsd = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos ? toUsd(state.value(symbol, pos.qty)) : 0;
    };

    const orders: OrderInput[] = [];
    const selling = new Set<string>();
    const queueSell = (symbol: string, fractionOfPosition: number): void => {
      const pos = state.positions.get(symbol);
      if (!pos || selling.has(symbol)) return;
      const qty =
        fractionOfPosition >= 0.999
          ? pos.qty
          : BigInt(Math.floor(Number(pos.qty) * fractionOfPosition));
      if (qty <= 0n) return;
      selling.add(symbol);
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    };
    const finish = (list: OrderInput[]): OrderInput[] => {
      const trimmed = list.slice(0, maxOrders);
      ordersSent += trimmed.length;
      return trimmed;
    };

    // Drawdown tripwire: halve the book once, then sit out PAUSE_BARS.
    if (drawdown > DRAWDOWN_TRIP && state.positions.size > 0 && bar >= pausedUntilBar) {
      for (const symbol of state.positions.keys()) queueSell(symbol, 0.5);
      pausedUntilBar = bar + PAUSE_BARS;
      deferredBuys = null;
      return finish(orders);
    }

    const priced = state.hello.symbols
      .map((s) => s.symbol)
      .filter((s) => state.close(s) !== null);
    const collectScores = (): Map<string, number> => {
      const scores = new Map<string, number>();
      for (const s of priced) {
        const score = scoreOf(s);
        if (score !== null) scores.set(s, score);
      }
      return scores;
    };

    let buys: BuyPlan = [];
    if (!entered) {
      entered = true;
      // Warm-up history lets us enter already tilted; without it,
      // enter equal-weight (like the baseline) and tilt from bar 6.
      const scores = collectScores();
      const weights =
        priced.length > 0 && scores.size === priced.length
          ? tiltedWeights(state, scores)
          : new Map(priced.map((s) => [s, TARGET_EXPOSURE / Math.max(1, priced.length)]));
      buys = [...weights].map(([symbol, w]) => ({ symbol, usd: w * equityUsd }));
    } else if (deferredBuys !== null) {
      buys = deferredBuys;
      deferredBuys = null;
    } else if (bar >= pausedUntilBar && bar >= REBALANCE_EVERY && bar % REBALANCE_EVERY === 0) {
      const scores = collectScores();
      if (scores.size > 0) {
        const targets = tiltedWeights(state, scores);
        for (const symbol of state.positions.keys()) {
          if (!targets.has(symbol)) queueSell(symbol, 1);
        }
        for (const [symbol, target] of targets) {
          const current = heldUsd(symbol) / equityUsd;
          const gap = target - current;
          if (gap > NO_TRADE_BAND) {
            buys.push({ symbol, usd: gap * equityUsd });
          } else if (gap < -NO_TRADE_BAND && current > 0) {
            queueSell(symbol, Math.min(0.95, -gap / current));
          }
        }
        // Ranking needs >= 8 trades; force one small rotation late
        // if the no-trade band kept the book too quiet.
        if (bar >= 48 && fillsSeen + ordersSent < 8 && buys.length === 0 && orders.length === 0) {
          const byScore = [...scores].sort((a, b) => a[1] - b[1]);
          const weakest = byScore[0]?.[0];
          const strongest = byScore[byScore.length - 1]?.[0];
          if (weakest && strongest && weakest !== strongest) {
            buys = [{ symbol: weakest, usd: 0.02 * equityUsd }];
            const strongestWeight = heldUsd(strongest) / equityUsd;
            if (strongestWeight > 0.03) queueSell(strongest, 0.02 / strongestWeight);
          }
        }
        // Buys funded by this bar's sells must wait for the proceeds.
        if (orders.length > 0 && buys.length > 0) {
          deferredBuys = buys;
          buys = [];
        }
      }
    }

    // Execute buys within cash, per-name cap room and order limits.
    // Deferred buys were sized against last bar's equity, so their
    // total can exceed the cash actually available now; scale the
    // whole plan down proportionally instead of filling first-come,
    // which would bias the book toward whichever symbols happen to
    // sort first and distort the intended tilt.
    let cashUsd = toUsd(state.cash) * 0.995;
    const weightCap = state.hello.caps.max_weight_bps / 10_000 - CAP_HEADROOM;
    const plannedUsd = buys.reduce((sum, b) => sum + Math.max(0, b.usd), 0);
    const buyScale = plannedUsd > cashUsd && plannedUsd > 0 ? cashUsd / plannedUsd : 1;
    for (const buy of buys) {
      if (orders.length >= maxOrders || selling.has(buy.symbol)) continue;
      const capRoomUsd = weightCap * equityUsd - heldUsd(buy.symbol);
      const spendUsd = Math.min(buy.usd * buyScale, cashUsd, capRoomUsd);
      if (!(spendUsd > 0)) continue;
      const units = BigInt(Math.floor(spendUsd * 10 ** quoteScale));
      if (units < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol: buy.symbol,
        notional_quote_units: units,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashUsd -= toUsd(units);
    }
    return finish(orders);
  },
});
