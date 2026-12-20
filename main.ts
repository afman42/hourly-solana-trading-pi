// Hourly Solana trading bot for the solana-bars-1h bars-replay harness.
//
// Why this shape: the competition ranks net PnL against an equal-weight
// buy-and-hold baseline, so the bot must (a) ride confirmed uptrends with more
// than an equal slice, (b) cut positions that turn down hard, and (c) sit in
// cash when nothing is trending up. Volatility-adjusted multi-lookback momentum
// does exactly that with no lookahead: every number below is computed from
// closes already received.

import {
  runBars,
  type BarsState,
  type OrderInput,
} from './vendor/makefun-bars.ts';

// Momentum lookbacks in bars, and how much each one counts. Short lookbacks
// react fast, long ones filter noise; 4/12/24 spans intraday to multi-day.
const LOOKBACKS = [4, 12, 24] as const;
const WEIGHTS = [0.5, 0.3, 0.2] as const;

// Portfolio shape: at most three names so one winner can carry the book, but
// never more than the harness caps allow.
const MAX_SLOTS = 3;

// Rebalance cadence: every four hourly bars. Churn costs fees and slippage.
const REBALANCE_EVERY = 4;

// Emergency exit: a 6-bar drop of ~4% with negative momentum means the trend
// broke; waiting for the next rebalance could give back the whole move.
const EMERGENCY_LOOKBACK = 6;
const EMERGENCY_THRESHOLD = Math.log(0.96);

// Wide slippage tolerance so orders fill rather than bounce in thin books;
// the harness still charges the pool's real impact.
const SLIPPAGE_BPS = 1000;

// Volatility floor so a flat market does not blow up the score.
const EPS = 1e-9;

// Per-symbol close history in human units (price_scale applied once per bar).
const history = new Map<string, number[]>();
const priceScale = new Map<string, number>();

// seq at which each symbol was last bought, used to avoid round-tripping a
// fresh fill (sell then rebuy pays fees twice for no signal change).
const lastBoughtSeq = new Map<string, number>();

// Buys deferred to the next batch because sells queued this batch: sale
// proceeds are not available inside the same reply.
let pendingBuys: string[] | null = null;

// True once the first scored rebalance happened, so the bot starts trading
// as soon as it has an opinion instead of waiting for seq % 4 === 0.
let started = false;

/** Record one close per hello symbol, every batch including warm-up. */
function recordCloses(state: BarsState): void {
  for (const sym of state.symbols.keys()) {
    const raw = state.close(sym);
    const scale = priceScale.get(sym) ?? 0;
    const hist = history.get(sym);
    if (raw !== null) {
      const price = Number(raw) / 10 ** scale;
      if (hist === undefined) history.set(sym, [price]);
      else hist.push(price);
    } else if (hist !== undefined && hist.length > 0) {
      // No bar this batch: carry the last price forward so lookbacks keep
      // their bar spacing.
      hist.push(hist[hist.length - 1]!);
    }
    // never priced: skip entirely, the symbol has no history yet
  }
}

/** Population stdev of the last `n` one-bar log returns. */
function volatility(closes: number[], n: number): number {
  const count = Math.min(n, closes.length - 1);
  if (count <= 0) return 0;
  const rets: number[] = [];
  for (let i = closes.length - count; i < closes.length; i++) {
    rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/**
 * Volatility-adjusted momentum: each lookback's log return divided by
 * vol * sqrt(lookback) (the expected drift scale), weighted and averaged over
 * whichever lookbacks are available. Null until more than 4 bars exist.
 */
function score(sym: string): number | null {
  const h = history.get(sym);
  if (h === undefined || h.length <= LOOKBACKS[0]) return null;
  const vol = volatility(h, 24);
  const last = h[h.length - 1]!;
  let sum = 0;
  let weightSum = 0;
  for (let k = 0; k < LOOKBACKS.length; k++) {
    const lb = LOOKBACKS[k]!;
    if (h.length > lb) {
      const ret = Math.log(last / h[h.length - 1 - lb]!);
      sum += WEIGHTS[k]! * (ret / (vol * Math.sqrt(lb) + EPS));
      weightSum += WEIGHTS[k]!;
    }
  }
  return weightSum > 0 ? sum / weightSum : null;
}

/** The 6-bar log return, or null when history is too short. */
function returnOver(sym: string, bars: number): number | null {
  const h = history.get(sym);
  if (h === undefined || h.length <= bars) return null;
  return Math.log(h[h.length - 1]! / h[h.length - 1 - bars]!);
}

interface Ranked {
  sym: string;
  score: number;
}

/** Symbols with a score, best first; ties break on symbol name for determinism. */
function ranked(state: BarsState): Ranked[] {
  const out: Ranked[] = [];
  for (const sym of state.symbols.keys()) {
    const s = score(sym);
    if (s !== null && Number.isFinite(s)) out.push({ sym, score: s });
  }
  out.sort((a, b) => (b.score - a.score) || (a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0));
  return out;
}

/**
 * Target holdings: the best `slots` positive scores, with hysteresis so a
 * held name ranked just outside the top stays put instead of being churned.
 */
function targetSymbols(state: BarsState, slots: number): string[] {
  const rankedList = ranked(state);
  const positive = rankedList.filter((r) => r.score > 0);
  const target: string[] = positive.slice(0, slots).map((r) => r.sym);
  const rankIndex = new Map<string, number>();
  rankedList.forEach((r, i) => rankIndex.set(r.sym, i));

  for (let i = 0; i < Math.min(positive.length, slots + 1); i++) {
    const sym = positive[i]!.sym;
    if (!state.positions.has(sym) || target.includes(sym)) continue;
    if (target.length >= slots) {
      // Replace the lowest-ranked target member we don't already hold.
      let worst: string | null = null;
      let worstRank = -1;
      for (const t of target) {
        if (state.positions.has(t)) continue;
        const r = rankIndex.get(t) ?? -1;
        if (r > worstRank) {
          worstRank = r;
          worst = t;
        }
      }
      if (worst === null) continue;
      target.splice(target.indexOf(worst), 1);
    }
    target.push(sym);
  }
  return target;
}

/** Whole-position sells for held names whose trend broke. */
function emergencySells(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [sym, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    const r6 = returnOver(sym, EMERGENCY_LOOKBACK);
    const s = score(sym);
    if (r6 !== null && s !== null && r6 < EMERGENCY_THRESHOLD && s < 0) {
      orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Evenly split cash over the entering names, capped by weight room. */
function buyOrders(state: BarsState, entering: string[], budget: number): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  if (entering.length === 0) return orders;
  const slice = budget / BigInt(entering.length);
  if (slice === 0n) return orders;
  // No single symbol may take more than 40% of cash in one reply: a bad fill
  // on one name must not be able to sink the book.
  const cashCap = (budget * 4n) / 10n;
  let spent = 0n;
  for (const sym of entering) {
    if (spent >= budget) break;
    if (state.close(sym) === null) continue; // unpriced: a buy would be rejected
    const room = state.weightRoom(sym);
    let size = slice < room ? slice : room;
    if (size > cashCap) size = cashCap;
    if (size <= 0n || size < minNotional) continue;
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: SLIPPAGE_BPS });
    spent += size;
    lastBoughtSeq.set(sym, state.seq);
  }
  return orders;
}

const bot = {
  onHello(state: BarsState): void {
    history.clear();
    priceScale.clear();
    lastBoughtSeq.clear();
    pendingBuys = null;
    started = false;
    for (const s of state.hello.symbols) priceScale.set(s.symbol, s.price_scale);
  },

  onBatch(state: BarsState): OrderInput[] {
    recordCloses(state);
    if (state.warmingUp) return []; // orders here are rejected by the harness

    const maxOrders = state.hello.caps.max_orders_per_bar;
    const slots = Math.min(MAX_SLOTS, state.hello.caps.max_open_positions, maxOrders);

    // A deferred buy round: the previous reply's sells have now settled, so
    // this batch's cash is real. Nothing else happens this batch.
    if (pendingBuys !== null) {
      const wanted = pendingBuys;
      pendingBuys = null;
      const entering = wanted.filter((s) => !state.positions.has(s));
      return buyOrders(state, entering, state.cash).slice(0, maxOrders);
    }

    const emergency = emergencySells(state);
    const rebalanceDue = (ranked(state).length > 0) && (!started || state.seq % REBALANCE_EVERY === 0);

    if (!rebalanceDue) return emergency.slice(0, maxOrders);

    started = true;
    const target = targetSymbols(state, slots);
    const targetSet = new Set(target);

    // Sell what left the target, but never a name bought last batch: that is
    // just paying fees to undo a fill (emergency exits are exempt).
    const sells: OrderInput[] = [];
    const soldAlready = new Set<string>();
    for (const o of emergency) {
      if (o.side === 'sell') soldAlready.add(o.symbol);
    }
    for (const [sym, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      if (targetSet.has(sym) || soldAlready.has(sym)) continue;
      const bought = lastBoughtSeq.get(sym);
      if (bought !== undefined && state.seq - bought < 2) continue;
      sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
    }

    const allSells = [...emergency, ...sells].slice(0, maxOrders);
    if (allSells.length > 0) {
      // Proceeds land next batch, so remember the buys for then.
      pendingBuys = target.filter((s) => !state.positions.has(s));
      return allSells;
    }

    const entering = target.filter((s) => !state.positions.has(s));
    return buyOrders(state, entering, state.cash).slice(0, maxOrders);
  },
};

await runBars(bot);
