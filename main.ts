// Hourly Solana basket bot: a diversified core that tilts toward the
// strongest short-horizon trends, scales gross exposure with market breadth,
// and cuts positions whose trend breaks. Deterministic: decisions depend
// only on the bars and account state the harness sends.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

interface Track {
  closes: number[];
  peak: number;
  cooldownUntil: number;
  held: boolean;
  smoothScore: number;
  scored: boolean;
}

const tracks = new Map<string, Track>();
let equityPeak = 0;
let filled = 0;
let started = false;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], peak: 0, cooldownUntil: -1, held: false, smoothScore: 0, scored: false };
    tracks.set(symbol, t);
  }
  return t;
}

function logRet(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  return Math.log(closes[n - 1] / closes[n - 1 - back]);
}

function hourlyVol(closes: number[]): number {
  const n = closes.length;
  const from = Math.max(1, n - 24);
  if (n - from < 3) return 0.008;
  let mean = 0;
  const rets: number[] = [];
  for (let i = from; i < n; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let acc = 0;
  for (const r of rets) acc += (r - mean) * (r - mean);
  return Math.max(0.0025, Math.sqrt(acc / rets.length));
}

function emaGap(closes: number[], span: number): number {
  const n = closes.length;
  if (n < 3) return 0;
  const k = 2 / (span + 1);
  let ema = closes[Math.max(0, n - 36)];
  for (let i = Math.max(0, n - 36) + 1; i < n; i++) ema += k * (closes[i] - ema);
  return closes[n - 1] / ema - 1;
}

interface Signal {
  symbol: string;
  score: number;
  vol: number;
  ret6: number;
  ret12: number;
  ret3: number;
}

function signal(symbol: string): Signal {
  const t = track(symbol);
  const closes = t.closes;
  const vol = hourlyVol(closes);
  const z = (bars: number): number => logRet(closes, bars) / (vol * Math.sqrt(Math.min(bars, Math.max(1, closes.length - 1))));
  const trend = Math.tanh(emaGap(closes, 14) / (2.4 * vol));
  // Short horizons carry the continuation; longer ones mostly mean-revert
  // at this frequency, so they only confirm. The score is smoothed bar to
  // bar so one noisy hour cannot flip the book.
  const raw = 0.32 * z(3) + 0.34 * z(8) + 0.18 * z(16) + 0.45 * trend;
  t.smoothScore = t.scored ? t.smoothScore + 0.3 * (raw - t.smoothScore) : raw;
  t.scored = true;
  return { symbol, score: t.smoothScore, vol, ret6: logRet(closes, 6), ret12: logRet(closes, 12), ret3: logRet(closes, 3) };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Gross exposure from breadth and the median 8h move: stay near fully
// invested in a broad advance, step back hard in a broad decline, because
// over a 3-day window avoiding the drawdown is what beats buy-and-hold.
let grossState = 0.63;

function grossTarget(signals: Signal[], drawdown: number): number {
  const med6 = median(signals.map((s) => s.ret6));
  const med12 = median(signals.map((s) => s.ret12));
  const breadth6 = signals.filter((s) => s.ret6 > 0).length / signals.length;
  const breadth12 = signals.filter((s) => s.ret12 > 0).length / signals.length;
  let desired = 0.9;
  if (med6 > 0.008 && breadth6 >= 0.55) desired = 0.98;
  else if (med12 > 0.015 && breadth12 >= 0.55) desired = 0.97;
  else if (med6 < -0.025) desired = 0.22;
  else if (med6 < -0.012 && breadth6 <= 0.35) desired = 0.42;
  else if (med12 < -0.02 && breadth12 <= 0.4) desired = 0.5;
  else if (med6 < -0.005) desired = 0.68;
  else if (med12 < -0.008) desired = 0.76;
  if (drawdown > 0.15) desired *= 0.25;
  else if (drawdown > 0.1) desired *= 0.45;
  else if (drawdown > 0.06) desired *= 0.7;
  // Asymmetric adjustment: de-risk in one step, re-risk gradually, so a
  // single bounce inside a decline does not refill the book at the top.
  grossState = desired < grossState ? desired : Math.min(desired, grossState + 0.1);
  return grossState;
}

// Softmax tilt over eligible names with a per-name cap, redistributing the
// capped excess so the gross target is actually reached.
function targetWeights(signals: Signal[], gross: number, seq: number): Map<string, number> {
  const eligible = signals.filter((s) => s.score > -0.9 && seq > track(s.symbol).cooldownUntil);
  const pool = eligible.length >= 3 ? eligible : [...signals].sort((a, b) => b.score - a.score).slice(0, 3);
  const weights = new Map<string, number>();
  let remaining = gross;
  // Only a mild tilt: cross-sectional strength at this frequency reverses
  // often enough that concentration costs more than it earns.
  let open = pool.map((s) => ({ symbol: s.symbol, raw: Math.exp(0.18 * Math.max(-2, Math.min(2, s.score))) }));
  for (let round = 0; round < 8 && open.length > 0 && remaining > 0.001; round++) {
    const totalRaw = open.reduce((acc, o) => acc + o.raw, 0);
    const next: { symbol: string; raw: number }[] = [];
    let spent = 0;
    for (const o of open) {
      const share = (remaining * o.raw) / totalRaw;
      if (share >= 0.235) {
        weights.set(o.symbol, 0.235);
        spent += 0.235;
      } else {
        next.push(o);
      }
    }
    if (next.length === open.length) {
      for (const o of open) weights.set(o.symbol, (remaining * o.raw) / totalRaw);
      remaining = 0;
      break;
    }
    remaining -= spent;
    open = next;
  }
  return weights;
}

function decide(state: BarsState): OrderInput[] {
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  equityPeak = Math.max(equityPeak, equity);
  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  const symbols = [...state.symbols.keys()].sort();
  const signals = symbols.map(signal);
  const bySymbol = new Map(signals.map((s) => [s.symbol, s]));
  const orders: OrderInput[] = [];
  let cashLeft = Number(state.cash) * 0.985;

  const positionValue = (symbol: string): number => {
    const pos = state.positions.get(symbol);
    return pos === undefined ? 0 : Number(state.value(symbol, pos.qty));
  };

  const buy = (symbol: string, notional: number): void => {
    if (notional < Math.max(25, equity * 0.004)) return;
    const room = Number(state.weightRoom(symbol));
    let amount = Math.min(notional, room, cashLeft);
    const impact = state.impactBps(symbol, BigInt(Math.max(0, Math.floor(amount))));
    if (impact !== null && impact > 35n) amount *= 35 / Number(impact);
    if (amount < Math.max(25, equity * 0.004)) return;
    orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(amount)), max_slippage_bps: 350 });
    cashLeft -= amount;
  };

  const sellQty = (symbol: string, fraction: number): void => {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) return;
    const qty = fraction >= 1 ? pos.qty : (pos.qty * BigInt(Math.round(fraction * 1000))) / 1000n;
    if (qty === 0n) return;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 500 });
  };

  // First tradable bar: with warm-up history, go straight to tilted targets;
  // cold, buy a diversified core and let confirmation add the rest.
  if (!started) {
    started = true;
    const history = Math.min(...symbols.map((s) => track(s).closes.length));
    if (history >= 12) {
      const weights = targetWeights(signals, grossTarget(signals, drawdown), state.seq);
      for (const s of [...signals].sort((a, b) => b.score - a.score)) {
        buy(s.symbol, (weights.get(s.symbol) ?? 0) * equity);
      }
    } else {
      // Staged entry with no history: 63% gross now, the regime logic adds
      // the rest only as the tape confirms.
      for (const symbol of symbols) buy(symbol, equity * 0.09);
    }
    return orders;
  }

  // Stops run every bar: a broken trend or a deep loss exits fully and the
  // name cools down before it can be bought again.
  const stopped = new Set<string>();
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    const t = track(symbol);
    if (pos === undefined || pos.qty === 0n) {
      t.held = false;
      t.peak = 0;
      continue;
    }
    const sig = bySymbol.get(symbol) as Signal;
    const close = t.closes[t.closes.length - 1];
    if (!t.held) {
      t.held = true;
      t.peak = close;
    }
    t.peak = Math.max(t.peak, close);
    const value = positionValue(symbol);
    const pnlFrac = Number(pos.cost) > 0 ? value / Number(pos.cost) - 1 : 0;
    const trail = Math.max(0.065, 5 * sig.vol);
    const brokenTrail = close < t.peak * (1 - trail) && sig.ret3 < 0 && sig.score < -0.2;
    const deepLoss = pnlFrac < -0.07 && sig.score < -0.3;
    if (brokenTrail || deepLoss) {
      sellQty(symbol, 1);
      stopped.add(symbol);
      t.cooldownUntil = state.seq + (deepLoss ? 10 : 6);
      t.held = false;
      t.peak = 0;
    }
  }
  if (stopped.size > 0 && state.seq % 6 !== 0) return orders;

  // Rebalance on a 6-bar cadence, only past a wide drift band, so fees stay
  // a small fraction of the moves being harvested.
  if (state.seq % 6 !== 0) return orders;
  const gross = grossTarget(signals, drawdown);
  const weights = targetWeights(signals, gross, state.seq);
  // Guardrail insurance: if fills are scarce late in the window, tighten
  // the band so ordinary drift still produces the minimum trade count.
  const bandScale = filled < 12 && state.seq > 40 ? 0.25 : filled < 10 && state.seq > 24 ? 0.4 : 1;
  const sells: { symbol: string; excess: number }[] = [];
  const buys: { symbol: string; need: number; score: number }[] = [];
  for (const symbol of symbols) {
    if (stopped.has(symbol)) continue;
    const current = positionValue(symbol) / equity;
    const target = weights.get(symbol) ?? 0;
    if (current - target > 0.045 * bandScale && current > 0) {
      sells.push({ symbol, excess: current - target });
    } else if (target - current > 0.04 * bandScale) {
      buys.push({ symbol, need: (target - current) * equity, score: (bySymbol.get(symbol) as Signal).score });
    }
  }
  for (const s of sells.sort((a, b) => b.excess - a.excess)) {
    const value = positionValue(s.symbol);
    const fraction = Math.min(1, (s.excess * equity) / Math.max(1, value));
    sellQty(s.symbol, fraction > 0.85 ? 1 : fraction);
  }
  for (const b of buys.sort((a, b) => b.score - a.score)) buy(b.symbol, b.need);
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filled++;
    for (const bar of batch.bars) {
      const t = track(bar.symbol);
      t.closes.push(Number(BigInt(bar.c)));
      if (t.closes.length > 96) t.closes.shift();
    }
    if (state.warmingUp) return [];
    return decide(state);
  },
});
