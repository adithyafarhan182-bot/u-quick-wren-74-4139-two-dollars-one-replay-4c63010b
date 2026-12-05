// Two Dollars, One Replay — original paper-trading bot for the pump.fun replay.
//
// Idea, in one paragraph: most fresh bonding-curve coins die, but a coin that
// is drawing broad, repeated buying (many distinct wallets, buy volume well
// above sell volume, price rising without going vertical, real SOL reserve
// already meaningful) often keeps rising for a few more minutes. This bot
// buys only that confirmation, in small size capped by the harness reserve
// rule, and leaves fast: a hard stop, a trailing stop once a move is real, a
// flow-reversal exit when sellers take over, and a time stop when nothing
// happens. At most five positions, no averaging down, no chasing a coin
// that already multiplied. A second tiny tier trades a moderate signal
// only when the distinct-coin pace falls behind the 20-coin guardrail, so
// meeting that bar costs little. Fees on this venue are roughly
// 1.25% a side plus the curve's own price impact, so the bot only trades
// when the recent move is already several times that friction and it exits
// rather than hoping a dead coin revives.
//
// Deterministic: no clock, no environment, no randomness. Time comes from
// the events' own timestamps; the final window is six hours, so new buys
// stop late in that window and everything is sold before it ends (the dev
// window is longer, so a dev grade shows roughly a final-length segment).

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing and risk constants (deliberately round, not curve-fit) ----
const TARGET_BUY_SOL = 0.45; // per core position, before the reserve cap bites
const MIN_BUY_SOL = 0.02; // below this the round trip is not worth its fees
const MAX_POSITIONS = 5;
const HARD_STOP = -0.06; // exit a position down 6% from its fill price
const TRAIL_ARM = 0.12; // trailing stop arms after a 12% gain
const TRAIL_GIVEBACK = 0.07; // ...and exits 7% below the peak price
const TAKE_PROFIT = 0.3; // bank a 30% gain outright: these moves fade fast
const STALE_SEC = 180; // no progress in 3 minutes: leave
const MAX_HOLD_SEC = 8 * 60; // never hold longer than this
const WINDOW_SEC = 6 * 3600; // the final replay window
const LAST_BUY_SEC = WINDOW_SEC - 30 * 60;
const FLATTEN_SEC = WINDOW_SEC - 8 * 60;

// ---- entry confirmation constants ----
const FLOW_SEC = 90; // recent-flow window for entries
const MIN_RESERVE_SOL = 2; // real SOL reserve: cap must allow a real order
const MAX_RESERVE_SOL = 30; // beyond this the easy part of the curve is gone
const MIN_BUY_VOL = 2; // SOL of buys inside the flow window
const MIN_BUY_SELL_RATIO = 2.8;
const MIN_BUYS = 8;
const MIN_UNIQUE_BUYERS = 7;
const MAX_SINGLE_BUY_SHARE = 0.45; // one wallet dominating = bundled, skip
const MIN_MOMENTUM = 0.02; // price rising over the flow window
const MAX_MOMENTUM = 0.45; // ...but not already vertical
const MAX_OFF_PEAK = 0.05; // price still within 5% of its recent peak
const MIN_AGE_SEC = 45;
const MAX_AGE_SEC = 12 * 60;

// Second tier, only for the guardrail pace (a round trip on 20+ coins):
// a moderate signal at tiny size, so meeting the bar costs little when the
// strict tier alone would trade too rarely. Never sized up, never repeated
// on the same coin, and it never takes the last free slot from the core.
const FILLER_BUY_SOL = 0.011;
const FILLER_MIN_RESERVE_SOL = 1.5;
const FILLER_MAX_RESERVE_SOL = 60;
const FILLER_MIN_BUY_VOL = 0.7;
const FILLER_MIN_RATIO = 1.7;
const FILLER_MIN_BUYS = 4;
const FILLER_MIN_BUYERS = 3;
const FILLER_MAX_MOMENTUM = 0.8;
const FILLER_MAX_OFF_PEAK = 0.1;
const FILLER_MIN_AGE_SEC = 20;
const FILLER_MAX_AGE_SEC = 30 * 60;
const FILLER_START_SEC = 1.5 * 3600;

interface FlowTrade {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string | null;
  createdT: number | null;
  firstT: number;
  price: number; // virtual quote / virtual token, scaled; only ratios matter
  reserveSol: number;
  trades: number;
  flow: FlowTrade[];
  priceHist: { t: number; price: number }[];
  entries: number; // entries taken on this coin (capped, with a cooldown)
  lastExitT: number;
}

interface PositionMeta {
  entryT: number;
  entryPrice: number;
  peakPrice: number;
  entryReserveSol: number;
  exitPending: boolean;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, PositionMeta>();
let t0: number | null = null;
let now = 0;
let roundTrips = 0;
let coreRoundTrips = 0;
const distinctDone = new Set<string>();
const pendingFiller = new Set<string>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // Scale to keep the ratio in a comfortable double range.
  return Number(vQuote) / Number(vToken);
}

function coinFor(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      createdT: null,
      firstT: t,
      price: 0,
      reserveSol: 0,
      trades: 0,
      flow: [],
      priceHist: [],
      entries: 0,
      lastExitT: -1e9,
    };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin): void {
  const cutoff = now - Math.max(FLOW_SEC, 180);
  while (c.flow.length > 0 && c.flow[0].t < cutoff) c.flow.shift();
  while (c.priceHist.length > 2 && c.priceHist[0].t < cutoff) c.priceHist.shift();
}

interface FlowStats {
  buyVol: number;
  sellVol: number;
  buys: number;
  uniqueBuyers: number;
  largestBuy: number;
  creatorSold: number;
  momentum: number;
  offPeak: number;
}

function flowStats(c: Coin, windowSec: number): FlowStats {
  const cutoff = now - windowSec;
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  let largestBuy = 0;
  let creatorSold = 0;
  const buyers = new Set<string>();
  for (const f of c.flow) {
    if (f.t < cutoff) continue;
    if (f.buy) {
      buyVol += f.sol;
      buys += 1;
      buyers.add(f.user);
      if (f.sol > largestBuy) largestBuy = f.sol;
    } else {
      sellVol += f.sol;
      if (c.creator !== null && f.user === c.creator) creatorSold += f.sol;
    }
  }
  let basePrice = 0;
  let peak = 0;
  for (const h of c.priceHist) {
    if (h.t < cutoff) continue;
    if (basePrice === 0) basePrice = h.price;
    if (h.price > peak) peak = h.price;
  }
  const momentum = basePrice > 0 ? c.price / basePrice - 1 : 0;
  const offPeak = peak > 0 ? 1 - c.price / peak : 0;
  return {
    buyVol,
    sellVol,
    buys,
    uniqueBuyers: buyers.size,
    largestBuy,
    creatorSold,
    momentum,
    offPeak,
  };
}

// Loosening factor for the guardrail pace: the entry bar needs 20 round
// trips in the window. If the bot is behind that pace well into the window,
// confirmation thresholds ease off in steps; early on they never do.
function paceFactor(elapsed: number): number {
  const coreHeld = [...held.values()].filter((m) => !m.filler).length;
  const done = coreRoundTrips + coreHeld;
  if (elapsed > 2.5 * 3600 && done < 14) return 0.55;
  if (elapsed > 1.5 * 3600 && done < 9) return 0.75;
  return 1;
}

function entryScore(c: Coin, loosen: number, filler: boolean): number | null {
  if (held.has(c.mint) || c.entries >= 3 || now - c.lastExitT < 120) return null;
  if (filler && (c.entries > 0 || distinctDone.has(c.mint))) return null;
  const minReserve = filler ? FILLER_MIN_RESERVE_SOL : MIN_RESERVE_SOL;
  const maxReserve = filler ? FILLER_MAX_RESERVE_SOL : MAX_RESERVE_SOL;
  if (c.reserveSol < minReserve || c.reserveSol > maxReserve) return null;
  if (c.createdT !== null) {
    const age = now - c.createdT;
    const maxAge = filler ? FILLER_MAX_AGE_SEC : MAX_AGE_SEC;
    const minAge = filler ? FILLER_MIN_AGE_SEC : MIN_AGE_SEC;
    if (age < minAge || age > maxAge) return null;
  } else if (c.trades < 25) {
    return null; // pre-existing coin: demand some observed history first
  }
  const s = flowStats(c, FLOW_SEC);
  const minBuyVol = filler ? FILLER_MIN_BUY_VOL : MIN_BUY_VOL * loosen;
  const minRatio = filler ? FILLER_MIN_RATIO : MIN_BUY_SELL_RATIO * (0.65 + 0.35 * loosen);
  const minBuys = filler ? FILLER_MIN_BUYS : Math.ceil(MIN_BUYS * loosen);
  const minBuyers = filler ? FILLER_MIN_BUYERS : Math.ceil(MIN_UNIQUE_BUYERS * loosen);
  const maxMomentum = filler ? FILLER_MAX_MOMENTUM : MAX_MOMENTUM;
  const maxOffPeak = filler ? FILLER_MAX_OFF_PEAK : MAX_OFF_PEAK;
  if (s.buyVol < minBuyVol) return null;
  if (s.buyVol < minRatio * Math.max(s.sellVol, 0.05)) return null;
  if (s.buys < minBuys) return null;
  if (s.uniqueBuyers < minBuyers) return null;
  if (s.largestBuy > (filler ? 0.55 : MAX_SINGLE_BUY_SHARE) * s.buyVol) return null;
  if (s.creatorSold > (filler ? 0.1 : 0.05)) return null; // creator already leaving
  if (s.momentum < (filler ? -0.1 : MIN_MOMENTUM * loosen) || s.momentum > maxMomentum) return null;
  if (s.offPeak > maxOffPeak) return null;
  // Rank by broad, heavy, still-rising flow; reserve depth breaks ties.
  return (
    Math.log1p(s.buyVol) * 2 +
    s.uniqueBuyers * 0.15 +
    Math.min(s.momentum, 0.6) +
    Math.log1p(c.reserveSol) * 0.3 -
    s.sellVol * 0.4
  );
}

function exitReason(c: Coin, meta: PositionMeta, elapsed: number): string | null {
  if (meta.entryPrice <= 0 || c.price <= 0) return null;
  if (c.price > meta.peakPrice) meta.peakPrice = c.price;
  const gain = c.price / meta.entryPrice - 1;
  const peakGain = meta.peakPrice / meta.entryPrice - 1;
  const heldSec = now - meta.entryT;
  if (elapsed >= FLATTEN_SEC) return 'flatten';
  if (gain <= (meta.filler ? -0.045 : HARD_STOP)) return 'stop';
  if (gain >= (meta.filler ? 0.11 : TAKE_PROFIT)) return 'take-profit';
  if (peakGain >= TRAIL_ARM && c.price <= meta.peakPrice * (1 - TRAIL_GIVEBACK)) return 'trailing';
  if (c.reserveSol < 0.55 * meta.entryReserveSol && gain < 0.05) return 'reserve-collapse';
  const s = flowStats(c, 60);
  if (s.creatorSold > 0.3 && gain < 0.15) return 'creator-exit';
  if (s.sellVol > 0.6 && s.sellVol > 1.6 * s.buyVol && gain < 0.1) return 'flow-reversal';
  if (heldSec > (meta.filler ? 90 : STALE_SEC) && gain < 0.02) return 'stale';
  if (heldSec > MAX_HOLD_SEC) return 'max-hold';
  return null;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // Fold fills first: they tell us real entry prices and completed exits.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const meta = held.get(f.mint);
        if (meta && f.side === 'sell') meta.exitPending = false;
        continue;
      }
      if (f.side === 'buy') {
        const c = coins.get(f.mint);
        const tokens = Number(BigInt(f.token_amount));
        const quote = Number(BigInt(f.quote_lamports));
        if (c && tokens > 0) {
          held.set(f.mint, {
            entryT: now,
            entryPrice: quote / tokens,
            peakPrice: c.price,
            entryReserveSol: c.reserveSol,
            exitPending: false,
            filler: pendingFiller.delete(f.mint),
          });
        }
      } else if (held.has(f.mint)) {
        const wasFiller = held.get(f.mint)?.filler ?? false;
        held.delete(f.mint);
        roundTrips += 1;
        if (!wasFiller) coreRoundTrips += 1;
        distinctDone.add(f.mint);
        const c = coins.get(f.mint);
        if (c) c.lastExitT = now;
      }
    }

    // Fold this batch's events into per-coin flow and price history.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = Number(BigInt(e.timestamp));
      if (t > 0) {
        if (t0 === null) t0 = t;
        if (t > now) now = t;
      }
      const c = coinFor(e.mint, now);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdT = t > 0 ? t : now;
        c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.reserveSol = 0;
      } else if (e.event === 'TradeEvent') {
        c.trades += 1;
        if (c.creator === null && e.creator) c.creator = e.creator;
        c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        c.flow.push({
          t: t > 0 ? t : now,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
        });
        if (c.price > 0) c.priceHist.push({ t: t > 0 ? t : now, price: c.price });
        prune(c);
      }
    }
    // Marks refresh held coins even when their own trades are not in batch.
    for (const m of batch.marks) {
      const c = coins.get(m.mint);
      if (!c) continue;
      const p = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
      if (p > 0) c.price = p;
      c.reserveSol = Number(BigInt(m.real_quote_reserves)) / SOL;
    }

    const elapsed = t0 === null ? 0 : now - t0;
    const orders: OrderInput[] = [];

    // Exits first: freeing a slot matters more than a new entry.
    for (const [mint, meta] of held) {
      if (meta.exitPending) continue;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount === 0n) continue;
      const c = coins.get(mint);
      if (!c) continue;
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // harness closes completed curves itself
      const reason = exitReason(c, meta, elapsed);
      if (reason === null) continue;
      meta.exitPending = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        // Stops pay for certainty; profit exits can be pickier.
        max_slippage_bps: reason === 'take-profit' || reason === 'trailing' ? 900 : 2200,
      });
    }

    // Entries: rank this batch's touched coins, fill free slots. Core tier
    // first at full size; the tiny filler tier only when the distinct-coin
    // pace is behind what the guardrail needs by the end of the window.
    if (elapsed < LAST_BUY_SEC && orders.length < 12) {
      const committed = state.committedPositionCount();
      let freeSlots = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - committed;
      if (freeSlots > 0) {
        const loosen = paceFactor(elapsed);
        const rank = (filler: boolean) => {
          const out: { c: Coin; score: number }[] = [];
          for (const mint of touched) {
            const c = coins.get(mint);
            if (!c) continue;
            if (state.curves.get(mint)?.complete) continue;
            const score = entryScore(c, loosen, filler);
            if (score !== null) out.push({ c, score });
          }
          out.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
          return out;
        };
        let freeCash = state.freeCashLamports();
        const txFee = state.txFeeLamports();
        const place = (c: Coin, amount: bigint, filler: boolean): boolean => {
          if (amount + txFee > freeCash) return false;
          c.entries += 1;
          if (filler) pendingFiller.add(c.mint);
          freeCash -= amount + txFee;
          freeSlots -= 1;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 700 });
          return true;
        };

        let placedCore = 0;
        for (const { c } of rank(false)) {
          if (placedCore >= 2 || freeSlots <= 0) break;
          const cap = state.maxBuyLamports(c.mint);
          const target = BigInt(Math.floor(TARGET_BUY_SOL * SOL));
          const amount = target < cap ? target : (cap * 97n) / 100n;
          if (amount < BigInt(Math.floor(MIN_BUY_SOL * SOL))) continue;
          if (place(c, amount, false)) placedCore += 1;
        }

        const distinct = distinctDone.size + held.size;
        const paceTarget = (21 * elapsed) / (5.5 * 3600) + 2;
        const behind = elapsed > FILLER_START_SEC && distinct < Math.min(21, paceTarget);
        const fillerOpen = [...held.values()].filter((m) => m.filler).length + pendingFiller.size;
        const slotFloor = elapsed > 4.5 * 3600 ? 1 : 2;
        if (behind && fillerOpen < 2 && freeSlots >= slotFloor) {
          for (const { c } of rank(true)) {
            const cap = state.maxBuyLamports(c.mint);
            const amount = BigInt(Math.floor(FILLER_BUY_SOL * SOL));
            if (amount > (cap * 92n) / 100n) continue;
            if (place(c, amount, true)) break; // one filler per batch
          }
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
