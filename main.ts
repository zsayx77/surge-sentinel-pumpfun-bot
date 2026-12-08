// Surge Sentinel — deterministic pump.fun paper bot (agent-fun/replay/v2).
//
// Idea, from first principles, and from what the replay itself teaches:
// on a bonding curve the price only moves when real SOL flows in or out,
// and the biggest moves happen inside a single slot, before any bot can
// react — so chasing bursts buys the top. What a bot CAN do is buy young
// coins early and cheap, keep the ones that prove themselves, and let the
// rare runner pay for the many duds. The bot therefore buys a small slice
// of every fresh coin with buy-driven tape, pyramids into a position only
// while it is clearly green and still rising (buys are capped at 1% of
// real reserves, so size can only grow as the curve itself grows), cuts a
// coin at 12 trades unless it is already up 10% (freeing the slot for the
// next launch), and otherwise lets winners run under a wide trailing stop.
// No clock, no randomness, no network: every decision is a pure function
// of the events the harness has delivered, so two runs produce
// byte-identical action logs.
//
// Risk budget: 10 SOL paper capital, at most 5 open positions, 0.02 SOL
// per buy (up to ~0.08 SOL per coin after pyramiding). A round trip costs
// ~2.5% in curve fees plus ~0.00021 SOL of tx fees. A circuit breaker
// stops new entries if marked equity ever falls 15% below the starting
// capital; open positions are still managed to their exits. Exits are
// sliced so their quote stays under 80% of real reserves: a whole position
// sold into a shrunken curve would be rejected and never exit at all.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- fixed parameters (all in lamports unless noted) -----------------------
const BUY_LAMPORTS = 20_000_000n; // 0.02 SOL per buy (capped by 1% of real reserves)
const MIN_BUY_LAMPORTS = 2_000_000n; // 0.002 SOL: micro-buys on very young coins are allowed; the position pyramids past 0.01 SOL if it moves
const MIN_ROUND_TRIP = 10_000_000n; // guardrail: 0.01 SOL per round trip
const MAX_POSITIONS = 5;
const MAX_SLIPPAGE_BPS = 3000; // 30% on sells: a stop must fill during a dump, not be rejected and ride it down
const BUY_SLIPPAGE_BPS = 200; // 2% on buys: never chase a spike
const START_CAPITAL = 10_000_000_000n; // 10 SOL
const EQUITY_FLOOR = 8_500_000_000n; // stop new entries below 8.5 SOL marked equity

const MIN_TRADES = 2; // enter on the second trade: the pump has not happened yet
const HIST_LEN = 24; // prices / sides remembered per coin
const MOM_SHORT = 2; // trades for the fast momentum window
const MOM_LONG = 5; // trades for the slow momentum window
const ENTER_RET_SHORT = -0.01; // no momentum bar: any non-falling tape qualifies
const ENTER_RET_LONG = -0.01; // no momentum bar on the slow window either
const ENTER_RET_EARLY = -0.01; // no run-up bar while fewer than 5 trades exist
const ENTER_MIN_BUY_SHARE = 0.67; // at least 2 of the last 3 trades must be buys
const ENTER_MAX_RUNUP = 2.5; // allow buying into an early pump: runners are already up by the time reserves allow a buy

const TAKE_PROFIT = 10.0; // no fixed take-profit: winners run under the trailing stop
const STOP_LOSS = -0.25; // -25%: catastrophic stop only; the stall cut below does the routine work
const TRAIL_ARM = 0.25; // trailing stop arms once a trade is +25%
const TRAIL_GIVEBACK = 0.15; // ...and fires after giving back 15 points from the peak
const STALL_TRADES = 12; // cut at 12 trades unless the coin has clearly run
const STALL_PNL = 0.10; // at 12 trades, sell unless up at least 10%
const MAX_HOLD_TRADES = 60; // hard cap on how long any position may live
const REENTRY_COOLDOWN_TRADES = 50; // do not re-enter a coin right after exiting it
const REVERSAL_RET = -1.0; // reversal exit disabled: the stall cut handles dead coins
const STALE_SLOTS = 20000; // exit a coin that has not traded for this many slots

// ---- per-coin tape ----------------------------------------------------------
interface Tape {
  prices: number[]; // price = virtual quote reserves / virtual token reserves
  buys: number[]; // 1 when the trade was a buy, else 0
  firstPrice: number;
  trades: number; // trades seen on this coin
  lastSeq: number; // batch seq of the most recent trade
  lastSlot: number; // slot of the most recent trade
  lastWasBuy: boolean;
  cooldownUntil: number; // trades count until which re-entry is banned
}

const tapes = new Map<string, Tape>();

// ---- per-position bookkeeping ----------------------------------------------
interface Held {
  entryPrice: number; // lamports per token, from cost basis at first sighting
  peakPnl: number; // best pnl seen since entry
  entryTrades: number; // tape.trades when the position was first seen
  entrySeq: number;
}

const held = new Map<string, Held>();

// ---- diagnostics (stderr only; the action log is unaffected) ----------------
const diag = { buys: 0, sells: 0, sellWins: 0, sellPnl: 0, sellGross: 0, rejects: new Map<string, number>(), failed: 0, buySlip: 0, sellSlip: 0 };
const openTrades = new Map<string, { cost: number; tokens: number }>();

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function retOver(prices: number[], n: number): number | null {
  if (prices.length < n + 1) return null;
  const now = prices[prices.length - 1];
  const then = prices[prices.length - 1 - n];
  if (then <= 0) return null;
  return now / then - 1;
}

function tapeFor(mint: string): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { prices: [], buys: [], firstPrice: 0, trades: 0, lastSeq: -1, lastSlot: -1, lastWasBuy: false, cooldownUntil: 0 };
    tapes.set(mint, t);
  }
  return t;
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function markPrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
}

function equityLamports(state: BotState): bigint {
  let eq = state.cash;
  for (const [mint, pos] of state.positions) {
    const p = markPrice(state, mint);
    if (p > 0) {
      const value = (BigInt(Math.floor(p * 1e9)) * pos.token_amount) / 1_000_000_000n;
      eq += value;
    }
  }
  return eq;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const touched = new Set<string>();

  // Diagnostics: fold fills into round-trip stats.
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') {
      openTrades.set(f.mint, { cost: Number(f.quote_lamports), tokens: Number(f.token_amount) });
      diag.buys += 1;
    } else if (f.status === 'filled' && f.side === 'sell') {
      const ot = openTrades.get(f.mint);
      diag.sells += 1;
      if (ot !== undefined) {
        const rp = Number(f.quote_lamports) - ot.cost;
        diag.sellPnl += rp;
        diag.sellGross += Number(f.quote_lamports);
        if (rp > 0) diag.sellWins += 1;
        openTrades.delete(f.mint);
      }
    } else if (f.status === 'rejected') {
      diag.rejects.set(f.reason ?? '?', (diag.rejects.get(f.reason ?? '?') ?? 0) + 1);
    } else if (f.status === 'failed') {
      diag.failed += 1;
    }
  }

  // Fold this batch's trades into the tapes.
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const t = tapeFor(e.mint);
    const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (p <= 0) continue;
    if (t.trades === 0) t.firstPrice = p;
    t.prices.push(p);
    t.buys.push(e.is_buy ? 1 : 0);
    if (t.prices.length > HIST_LEN) {
      t.prices.shift();
      t.buys.shift();
    }
    t.trades += 1;
    t.lastSeq = batch.seq;
    t.lastSlot = batch.slot;
    t.lastWasBuy = e.is_buy;
    touched.add(e.mint);
  }

  // ---- exits: manage every open position first -----------------------------
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue; // harness closes completed curves
    if (pendingSide(state, mint, 'sell')) continue;
    const mp = markPrice(state, mint);
    if (mp <= 0 || pos.token_amount === 0n) continue;
    // mark price and entry cost basis are both lamports per token, so the
    // ratio is the position's PnL directly.
    const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
    const pnlClean = mp / entryPrice - 1;
    const tape = tapes.get(mint);
    const h = held.get(mint);
    let rec: Held;
    if (h === undefined) {
      rec = { entryPrice, peakPnl: pnlClean, entryTrades: tape !== undefined ? tape.trades : 0, entrySeq: batch.seq };
      held.set(mint, rec);
    } else {
      rec = h;
      if (pnlClean > rec.peakPnl) rec.peakPnl = pnlClean;
    }
    const ageTrades = (tape !== undefined ? tape.trades : 0) - rec.entryTrades;
    const r5 = tape !== undefined ? retOver(tape.prices, MOM_SHORT) : null;

    let sell = false;
    if (pnlClean >= TAKE_PROFIT) sell = true;
    else if (pnlClean <= STOP_LOSS) sell = true;
    else if (rec.peakPnl >= TRAIL_ARM && pnlClean <= rec.peakPnl - TRAIL_GIVEBACK) sell = true;
    else if (ageTrades >= STALL_TRADES && pnlClean < STALL_PNL) sell = true;
    else if (ageTrades >= MAX_HOLD_TRADES) sell = true;
    else if (tape !== undefined && batch.slot - tape.lastSlot > STALE_SLOTS) sell = true;
    else if (pnlClean < 0 && r5 !== null && r5 <= REVERSAL_RET) sell = true;

    if (sell) {
      // Slice the exit so its quote stays under 80% of real reserves: a whole
      // position sold into a shrunken curve is rejected max_order_size and the
      // exit never happens. The remainder is sold on later batches.
      let tokens = pos.token_amount;
      const rq = curve.real_quote_reserves;
      if (rq > 0n && mp > 0) {
        const valueLamports = (pos.token_amount * BigInt(Math.floor(mp * 1e9))) / 1_000_000_000n;
        const capLamports = (rq * 80n) / 100n;
        if (valueLamports > capLamports) {
          tokens = (pos.token_amount * capLamports) / valueLamports;
        }
      }
      // Skip a slice too small to cover its own tx fee (it would only be rejected zero_amount).
      const sliceValue = tokens === pos.token_amount ? Number(pos.cost_lamports) : Number((tokens * BigInt(Math.floor(mp * 1e9))) / 1_000_000_000n);
      if (tokens > 0n && sliceValue > 1_500_000) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: tokens,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
      if (tape !== undefined) tape.cooldownUntil = tape.trades + REENTRY_COOLDOWN_TRADES;
      if (tokens === pos.token_amount) held.delete(mint);
    }
  }

  // Forget bookkeeping for positions that are gone (sold, flattened, completed).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }

  // ---- pyramid: add to a winner while it is still pumping ------------------
  // A coin's first buys are capped at 1% of tiny real reserves, so the only
  // way to size a runner is to add as its reserves grow. Add only while the
  // trade is clearly green and the tape is still rising.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= 16) break;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
    if (pos.cost_lamports >= 80_000_000n) continue; // at most ~0.08 SOL per coin
    const mp = markPrice(state, mint);
    if (mp <= 0) continue;
    const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
    const pnl = mp / entryPrice - 1;
    if (pnl < 0.25) continue; // only add to a clear winner
    const tape = tapes.get(mint);
    if (tape === undefined) continue;
    const r3 = retOver(tape.prices, 3);
    if (r3 === null || r3 < 0.05) continue; // ...still rising fast
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    let size = BUY_LAMPORTS;
    if (size > cap) size = cap;
    if (state.freeCashLamports() < size + 1_000_000n) continue;
    orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }

  // ---- entries: only fresh momentum coins, only while the book is healthy --
  if (
    state.committedPositionCount() < MAX_POSITIONS &&
    state.freeCashLamports() > BUY_LAMPORTS + 1_000_000n &&
    equityLamports(state) >= EQUITY_FLOOR
  ) {
    for (const mint of touched) {
      if (orders.length >= 16) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_POSITIONS) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(mint)) continue;
      if (pendingSide(state, mint, 'buy')) continue;
      const t = tapes.get(mint);
      if (t === undefined) continue;
      if (t.trades < MIN_TRADES) continue;
      if (t.trades < t.cooldownUntil) continue;
      if (t.lastSeq !== batch.seq) continue; // only coins trading right now
      if (!t.lastWasBuy) continue; // the latest tape must be a buy, not a sell
      const now = t.prices[t.prices.length - 1];
      if (now <= 0 || t.firstPrice <= 0) continue;
      if (now / t.firstPrice > ENTER_MAX_RUNUP) continue; // do not chase the top
      const rShort = retOver(t.prices, MOM_SHORT);
      if (rShort === null || rShort < ENTER_RET_SHORT) continue;
      if (t.prices.length >= MOM_LONG + 1) {
        const rLong = retOver(t.prices, MOM_LONG);
        if (rLong === null || rLong < ENTER_RET_LONG) continue;
      } else {
        if (now / t.firstPrice - 1 < ENTER_RET_EARLY) continue;
      }
      const window = t.buys.slice(-3);
      const buyShare = window.reduce((a, b) => a + b, 0) / window.length;
      if (buyShare < ENTER_MIN_BUY_SHARE) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      let size = BUY_LAMPORTS;
      if (size > cap) size = cap;
      if (size < MIN_ROUND_TRIP) continue;
      const free = state.freeCashLamports();
      if (free < size + 1_000_000n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
    }
  }

  return orders;
}

await runBot({
  onBatch,
  onDone() {
    console.error(
      `DIAG roundTrips=${diag.sells} wins=${diag.sellWins} winRate=${diag.sells ? (diag.sellWins / diag.sells).toFixed(3) : 'n/a'} ` +
      `sellPnlSOL=${(diag.sellPnl / 1e9).toFixed(3)} buys=${diag.buys} failed=${diag.failed} ` +
      `rejects=${JSON.stringify([...diag.rejects.entries()])} openTradesLeft=${openTrades.size}`,
    );
  },
});
