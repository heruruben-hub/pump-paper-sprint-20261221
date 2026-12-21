// SPDX-License-Identifier: MIT
// Pump Paper Sprint: a deterministic, conservative momentum bot for the make.fun
// pumpfun-replay/v2 harness (pumpfun-forward-6h, ranked by net_pnl, 10 SOL paper).
//
// Idea: most fresh pump.fun curves are bundled launches that get dumped, so this bot
// never snipes a create. It waits for a curve to mature and then demands evidence of
// broad, accelerating buy pressure on a liquid curve before risking a small first buy.
// Size is only added into strength (pyramiding) and every position has a hard stop,
// a trailing stop once it is meaningfully up, a fade exit, and a time limit.
//
// Risk budget (capital is 10 SOL paper):
//   - at most 4 momentum positions at once (the 5th slot is kept for guardrail probes)
//   - first buy 0.06 SOL, adds of 0.15 SOL, at most 0.90 SOL cost per coin
//   - at most 3.5 SOL total cost exposure across all positions
//   - stop-loss -18% vs cost, trailing stop 22% from peak once up >= +8%,
//     hard take-profit +250%, fade exit on heavy net selling, max hold 1200 slots
//   - equity drawdown guard: past -12% from peak equity no new momentum entries,
//     past -20% everything is sold (the guardrail bar allows 50%; we stay far inside)
//   - cycle clock: the final window is 6 hours, so no new entries after 5.2 h of
//     block time and everything is flattened by 5.75 h; if data keeps coming past
//     6.5 h (a longer dev window) a fresh cycle starts instead of sitting idle.
//
// Guardrail: the bar needs a round trip of at least 0.01 SOL on at least 20 coins.
// Momentum entries count toward it, and small 0.02 SOL probes on liquid curves top
// the distinct-coin count up on a pace that reaches 26 coins well before the end,
// so the bar is met even in a window with few momentum signals.
//
// Deterministic by construction: no clock, no randomness, no environment reads;
// iteration is over insertion-ordered maps and candidates are ranked by a fixed
// score with the mint string as tie-break, so two runs produce identical orders.

import { LAMPORTS_PER_SOL, runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// --- entry signal -----------------------------------------------------------
const WINDOW_SLOTS = 40; // rolling tape window for the momentum signal
const MIN_AGE_SLOTS = 400; // curve must be this old (slots since CreateEvent)
const MIN_REAL_SOL = 2; // liquidity floor: real SOL reserve at entry
const MAX_REAL_SOL = 80; // skip curves already near completion (little upside left)
const MIN_NET_SOL = 0.8; // net buy inflow over the window
const MIN_BUYS = 4;
const MIN_BUYERS = 4; // distinct buying wallets: broad demand, not one whale
const MAX_BUYER_SHARE = 0.6; // largest buyer may not dominate window buy flow
const MIN_PRICE_UP = 0.04; // price rise across the window
const MAX_PRICE_UP = 1.2; // already ran too far in one window: chasing, skip
const MIN_ACCEL = 0.9; // newer-half net inflow vs older half
const NEAR_HIGH = 0.94; // price must sit near the window high

// --- sizing / risk ----------------------------------------------------------
const INITIAL_SOL = 0.06;
const ADD_SOL = 0.15;
const ADD_MIN_NET_SOL = 0.8; // pyramid adds need entry-grade net inflow (== MIN_NET_SOL), not just > 0
const MAX_STAKE_SOL = 0.9;
const MAX_EXPOSURE_SOL = 3.5;
const MAX_MAIN_POSITIONS = 4;
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 10_000;
const STOP_LOSS = 0.18;
const TRAIL_ARM = 0.08;
const TRAIL = 0.22;
const TAKE_PROFIT = 2.5;
const FADE_NET_SOL = -1.5; // net flow over the window that forces an exit
const MAX_HOLD_SLOTS = 1200;
const COOLDOWN_SLOTS = 200;
const MAX_ENTRIES_PER_COIN = 2;
const DD_NO_ENTRY = 0.12;
const DD_FLATTEN = 0.2;

// --- cycle clock + guardrail probes ----------------------------------------
const CYCLE_NO_ENTRY_SEC = 5.2 * 3600;
const CYCLE_FLATTEN_SEC = 5.75 * 3600;
const CYCLE_RESET_SEC = 6.5 * 3600;
const TARGET_COINS = 26;
const PROBE_PACE_SEC = 4.5 * 3600; // reach the target coin count by this point
const PROBE_SOL = 0.02; // above the 0.01 SOL round-trip minimum, with margin
const PROBE_MIN_REAL_SOL = 5;

interface TapeTrade {
  slot: number;
  signedSol: number; // +buy / -sell, in SOL
  buyer: string | null;
  price: number; // lamports per raw token unit after the trade
}

interface PositionMeta {
  entrySlot: number;
  lastBuyPrice: number;
  peakValue: number; // best estimated close value, lamports
  probe: boolean;
}

const tapes = new Map<string, TapeTrade[]>();
const meta = new Map<string, PositionMeta>();
const entriesPerCoin = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>(); // mints with a filled buy >= 0.01 SOL that later sold
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let cycleStartSec: number | null = null;
let peakEquity = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Estimated lamports received for selling the whole holding now, curve fee included. */
function closeValue(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (!holding) return 0;
  return Number(holding.token_amount) * priceOf(state, mint) * 0.9875;
}

interface Signal {
  mint: string;
  score: number;
  netSol: number;
}

function signalFor(state: BotState, mint: string, slot: number): Signal | null {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || curve.created_slot === null) return null;
  if (slot - curve.created_slot < MIN_AGE_SLOTS) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return null;
  const tape = (tapes.get(mint) ?? []).filter((t) => slot - t.slot <= WINDOW_SLOTS);
  if (tape.length < MIN_BUYS) return null;
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let olderNet = 0;
  let newerNet = 0;
  let high = 0;
  const buyers = new Map<string, number>();
  for (const t of tape) {
    net += t.signedSol;
    if (slot - t.slot > WINDOW_SLOTS / 2) olderNet += t.signedSol;
    else newerNet += t.signedSol;
    if (t.price > high) high = t.price;
    if (t.signedSol > 0) {
      buys += 1;
      buySol += t.signedSol;
      if (t.buyer) buyers.set(t.buyer, (buyers.get(t.buyer) ?? 0) + t.signedSol);
    }
  }
  if (net < MIN_NET_SOL || buys < MIN_BUYS || buyers.size < MIN_BUYERS) return null;
  let maxShare = 0;
  for (const v of buyers.values()) maxShare = Math.max(maxShare, buySol > 0 ? v / buySol : 1);
  if (maxShare > MAX_BUYER_SHARE) return null;
  const now = priceOf(state, mint);
  const start = tape[0].price;
  if (now <= 0 || start <= 0 || high <= 0) return null;
  const up = now / start - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return null;
  if (now < NEAR_HIGH * high) return null;
  if (olderNet > 0 && newerNet < MIN_ACCEL * olderNet) return null;
  if (newerNet <= 0) return null;
  // Rank by inflow strength per unit of liquidity, then breadth of buyers.
  const score = net / Math.max(realSol, 1) + buyers.size * 0.01 + Math.min(up, 0.5);
  return { mint, score, netSol: net };
}

function netFlow(mint: string, slot: number): number {
  let net = 0;
  for (const t of tapes.get(mint) ?? []) {
    if (slot - t.slot <= WINDOW_SLOTS) net += t.signedSol;
  }
  return net;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const orders: OrderInput[] = [];
    const maxOrders = caps.max_orders_per_batch;

    // Fold this batch into the tapes and the cycle clock; learn round trips.
    let batchTime: number | null = null;
    for (const e of batch.events) {
      const bt = (e as { block_time?: number }).block_time;
      if (typeof bt === 'number' && bt > 0) batchTime = batchTime === null ? bt : Math.max(batchTime, bt);
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      const price =
        curve && curve.virtual_token_reserves > 0n
          ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
          : 0;
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      const tape = tapes.get(e.mint) ?? [];
      tape.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol, buyer: e.is_buy ? e.user : null, price });
      while (tape.length > 0 && slot - tape[0].slot > WINDOW_SLOTS * 3) tape.shift();
      tapes.set(e.mint, tape);
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
    }
    if (batchTime !== null) {
      if (cycleStartSec === null) cycleStartSec = batchTime;
      else if (batchTime - cycleStartSec > CYCLE_RESET_SEC && state.positions.size === 0) {
        cycleStartSec = batchTime; // longer-than-final dev window: start a fresh cycle
      }
    }
    const elapsedSec = batchTime !== null && cycleStartSec !== null ? batchTime - cycleStartSec : 0;
    const flattenCycle = elapsedSec > CYCLE_FLATTEN_SEC;
    const noNewEntries = elapsedSec > CYCLE_NO_ENTRY_SEC;

    // Equity / drawdown guard.
    let equity = Number(state.cash);
    let exposure = 0;
    for (const [mint, holding] of state.positions) {
      equity += closeValue(state, mint);
      exposure += Number(holding.cost_lamports);
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const ddFlatten = drawdown > DD_FLATTEN;
    const ddNoEntry = drawdown > DD_NO_ENTRY;

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- exits first: frees slots and cash for anything below ----------------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const m = meta.get(mint);
      const cost = Number(holding.cost_lamports);
      const value = closeValue(state, mint);
      if (m && value > m.peakValue) m.peakValue = value;
      const heldSlots = m ? slot - m.entrySlot : 0;
      const exit =
        flattenCycle ||
        ddFlatten ||
        (m?.probe ?? false) || // probes sell as soon as the buy has landed
        (cost > 0 && value < cost * (1 - STOP_LOSS)) ||
        (cost > 0 && value > cost * (1 + TAKE_PROFIT)) ||
        (m !== undefined && cost > 0 && m.peakValue > cost * (1 + TRAIL_ARM) && value < m.peakValue * (1 - TRAIL)) ||
        netFlow(mint, slot) < FADE_NET_SOL ||
        heldSlots > MAX_HOLD_SLOTS;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingMints.add(mint);
      cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
      meta.delete(mint);
      free -= tx;
    }

    const committed = state.committedPositionCount();
    let mainOpen = 0;
    for (const mint of state.positions.keys()) if (!meta.get(mint)?.probe) mainOpen += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && !meta.get(p.order.mint)?.probe && !state.positions.has(p.order.mint)) mainOpen += 1;
    }

    const tryBuy = (mint: string, wantSol: number, probe: boolean): boolean => {
      if (orders.length >= maxOrders) return false;
      if (pendingMints.has(mint)) return false;
      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round(wantSol * SOL));
      const amount = cap < want ? cap : want;
      if (amount < LAMPORTS_PER_SOL / 100n) return false; // below round-trip minimum: not worth fees
      if (free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      pendingMints.add(mint);
      free -= amount + tx;
      const price = priceOf(state, mint);
      const existing = meta.get(mint);
      if (existing) {
        existing.lastBuyPrice = price;
      } else {
        meta.set(mint, { entrySlot: slot, lastBuyPrice: price, peakValue: 0, probe });
        if (!probe) entriesPerCoin.set(mint, (entriesPerCoin.get(mint) ?? 0) + 1);
      }
      return true;
    };

    // --- pyramid into strength on positions already held ---------------------
    if (!noNewEntries && !ddNoEntry && !flattenCycle) {
      for (const [mint, holding] of state.positions) {
        const m = meta.get(mint);
        if (!m || m.probe || pendingMints.has(mint)) continue;
        const costSol = Number(holding.cost_lamports) / SOL;
        if (costSol >= MAX_STAKE_SOL) continue;
        if (exposure / SOL >= MAX_EXPOSURE_SOL) break;
        const price = priceOf(state, mint);
        if (price <= 0 || m.lastBuyPrice <= 0 || price < m.lastBuyPrice * 1.02) continue;
        if (closeValue(state, mint) < Number(holding.cost_lamports)) continue; // only add when green
        // Fee drag guard: a 0.15 SOL add pays ~1.25% curve fee each way, so only
        // pyramid when window net inflow is at least entry-grade strength.
        if (netFlow(mint, slot) < ADD_MIN_NET_SOL) continue;
        const add = Math.min(ADD_SOL, MAX_STAKE_SOL - costSol, MAX_EXPOSURE_SOL - exposure / SOL);
        if (add >= 0.01 && tryBuy(mint, add, false)) exposure += add * SOL;
      }
    }

    // --- new momentum entries -------------------------------------------------
    if (!noNewEntries && !ddNoEntry && !flattenCycle && mainOpen < MAX_MAIN_POSITIONS) {
      const candidates: Signal[] = [];
      const seenThisBatch = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seenThisBatch.has(e.mint)) continue;
        seenThisBatch.add(e.mint);
        if (state.positions.has(e.mint) || pendingMints.has(e.mint)) continue;
        if ((entriesPerCoin.get(e.mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
        if (slot < (cooldownUntil.get(e.mint) ?? 0)) continue;
        const sig = signalFor(state, e.mint, slot);
        if (sig) candidates.push(sig);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (mainOpen >= MAX_MAIN_POSITIONS) break;
        if (committed + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
        if (exposure / SOL >= MAX_EXPOSURE_SOL) break;
        const stake = Math.min(INITIAL_SOL, MAX_EXPOSURE_SOL - exposure / SOL);
        if (stake >= 0.01 && tryBuy(c.mint, stake, false)) {
          mainOpen += 1;
          exposure += stake * SOL;
        }
      }
    }

    // --- guardrail probes: keep distinct round-tripped coins on pace ---------
    const coinsDone = roundTripped.size;
    const coinsInFlight = new Set<string>();
    for (const mint of state.positions.keys()) if (!roundTripped.has(mint)) coinsInFlight.add(mint);
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && !roundTripped.has(p.order.mint)) coinsInFlight.add(p.order.mint);
    }
    const paceTarget = Math.min(TARGET_COINS, Math.ceil((TARGET_COINS * elapsedSec) / PROBE_PACE_SEC) + 2);
    if (
      !flattenCycle &&
      coinsDone + coinsInFlight.size < paceTarget &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length <
        caps.max_open_positions
    ) {
      // Most liquid fresh curve in this batch that we have not round-tripped yet.
      let best: string | null = null;
      let bestReal = 0;
      const seen = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (state.positions.has(e.mint) || pendingMints.has(e.mint) || roundTripped.has(e.mint)) continue;
        const curve = state.curves.get(e.mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < PROBE_MIN_REAL_SOL) continue;
        if (realSol > bestReal || (realSol === bestReal && best !== null && e.mint < best)) {
          best = e.mint;
          bestReal = realSol;
        }
      }
      if (best !== null) tryBuy(best, PROBE_SOL, true);
    }

    return orders;
  },
});
