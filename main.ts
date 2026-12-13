// Rebound Ledger — deterministic pump.fun paper bot (agent-fun/replay/v2).
//
// Protocol: the harness opens with a hello line, then sends one batch per
// slot carrying events; each batch must be answered with exactly one reply
// holding that slot's orders. Decisions use only the batch stream, so two
// runs over the same window produce byte-identical order logs.
//
// Idea: fresh pump.fun momentum is mostly other people's exit liquidity by
// the time a two-slot-latency fill lands. This bot instead keeps a ledger
// of every coin it has seen — peak price, real SOL reserve, distinct
// buyers, creator behaviour — and only buys a coin that already proved
// demand, has since fallen to a fraction of its peak, and has just ticked
// back up on a buy. Exits are mechanical and written down in advance:
// bank a strong bounce, cut a failed one quickly, trail a runner, leave
// at once if the creator sells or the curve completes, and free the slot
// when a position goes nowhere. One trade per coin, ever: turnover across
// many mints is what satisfies the round-trip guardrail, and small stakes
// keep the drawdown shallow.

import { createInterface } from 'node:readline';

const LAMPORTS_PER_SOL = 1_000_000_000;

type Ledger = {
  creator: string;
  peakPrice: number;
  lastPrice: number;
  priorPrice: number;
  reserveSol: number;
  buyers: Set<string>;
  tradeCount: number;
  lastTradeSlot: number;
  creatorSold: boolean;
  completed: boolean;
  lastTradeWasBuy: boolean;
};

type Position = {
  tokens: string;
  entryPrice: number;
  bestPrice: number;
  openedSlot: number;
};

const ledger = new Map<string, Ledger>();
const positions = new Map<string, Position>();
const tradedOnce = new Set<string>();
const inFlight = new Map<string, string>(); // client_id -> mint
let nextOrder = 0;
let windowStartSlot = -1;
let positionCap = 5;
let orderCap = 16;

function spotPrice(quoteReserves: string, tokenReserves: string): number {
  const quote = Number(quoteReserves);
  const token = Number(tokenReserves);
  if (!Number.isFinite(quote) || !Number.isFinite(token) || token <= 0) return 0;
  return (quote / token) * LAMPORTS_PER_SOL;
}

function entryFor(mint: string): Ledger {
  let row = ledger.get(mint);
  if (!row) {
    row = {
      creator: '',
      peakPrice: 0,
      lastPrice: 0,
      priorPrice: 0,
      reserveSol: 0,
      buyers: new Set<string>(),
      tradeCount: 0,
      lastTradeSlot: 0,
      creatorSold: false,
      completed: false,
      lastTradeWasBuy: false,
    };
    ledger.set(mint, row);
  }
  return row;
}

function absorb(batch: any): void {
  for (const fill of batch.fills ?? []) inFlight.delete(fill.client_id);

  for (const ev of batch.events ?? []) {
    const row = entryFor(ev.mint);
    if (ev.event === 'CreateEvent') {
      row.creator = ev.creator ?? ev.user ?? '';
      row.lastTradeSlot = ev.slot;
    } else if (ev.event === 'TradeEvent') {
      if (!row.creator && ev.creator) row.creator = ev.creator;
      const price = spotPrice(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      if (price > 0) {
        row.priorPrice = row.lastPrice;
        row.lastPrice = price;
        if (price > row.peakPrice) row.peakPrice = price;
      }
      row.reserveSol = Number(ev.real_quote_reserves) / LAMPORTS_PER_SOL;
      row.tradeCount += 1;
      row.lastTradeSlot = ev.slot;
      row.lastTradeWasBuy = ev.is_buy === true;
      if (ev.is_buy && row.buyers.size < 80) row.buyers.add(ev.user);
      if (!ev.is_buy && row.creator !== '' && ev.user === row.creator) {
        row.creatorSold = true;
      }
    } else if (ev.event === 'CompleteEvent') {
      row.completed = true;
    }
  }

  for (const mark of batch.marks ?? []) {
    const row = entryFor(mark.mint);
    const price = spotPrice(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    if (price > 0) {
      row.lastPrice = price;
      if (price > row.peakPrice) row.peakPrice = price;
    }
    row.reserveSol = Number(mark.real_quote_reserves) / LAMPORTS_PER_SOL;
  }

  const stillHeld = new Set<string>();
  for (const pos of batch.account?.positions ?? []) {
    stillHeld.add(pos.mint);
    const row = ledger.get(pos.mint);
    const known = positions.get(pos.mint);
    if (!known) {
      positions.set(pos.mint, {
        tokens: pos.token_amount,
        entryPrice: row && row.lastPrice > 0 ? row.lastPrice : 0,
        bestPrice: row ? row.lastPrice : 0,
        openedSlot: batch.slot,
      });
    } else {
      known.tokens = pos.token_amount;
      if (row && row.lastPrice > known.bestPrice) known.bestPrice = row.lastPrice;
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!stillHeld.has(mint)) positions.delete(mint);
  }
}

function exitOrders(slot: number): any[] {
  const orders: any[] = [];
  const busy = new Set(inFlight.values());
  for (const [mint, pos] of positions) {
    if (orders.length >= orderCap) break;
    if (busy.has(mint)) continue;
    const row = ledger.get(mint);
    if (!row || row.lastPrice <= 0 || pos.entryPrice <= 0) continue;
    const gain = row.lastPrice / pos.entryPrice - 1;
    const ageSlots = slot - pos.openedSlot;
    const fadedRunner =
      pos.bestPrice >= pos.entryPrice * 1.28 && row.lastPrice <= pos.bestPrice * 0.84;
    const leave =
      gain >= 0.3 || // bank the bounce
      gain <= -0.08 || // the bounce failed; do not wait for worse
      fadedRunner || // trailing stop on a runner
      row.creatorSold ||
      row.completed ||
      (ageSlots > 3600 && gain < 0.03); // dead money frees its slot
    if (!leave) continue;
    const clientId = `exit-${nextOrder++}`;
    inFlight.set(clientId, mint);
    orders.push({
      side: 'sell',
      client_id: clientId,
      mint,
      token_amount: pos.tokens,
      max_slippage_bps: 500,
    });
  }
  return orders;
}

function entryOrders(batch: any, alreadyPlaced: number): any[] {
  const slot: number = batch.slot;
  const elapsed = slot - windowStartSlot;
  const cashSol = Number(batch.account?.cash_lamports ?? 0) / LAMPORTS_PER_SOL;
  const busy = new Set(inFlight.values());

  // Criteria start strict and relax as the window ages, so the 20-coin
  // round-trip guardrail still fills even in a quiet six hours.
  const late = elapsed > 28000;
  const veryLate = elapsed > 43000;
  const maxVsPeak = veryLate ? 0.7 : late ? 0.6 : 0.5;
  const minReserveSol = veryLate ? 3 : late ? 4 : 6;
  const minBuyers = veryLate ? 5 : late ? 6 : 8;

  let room = Math.min(positionCap - positions.size, orderCap - alreadyPlaced);
  if (room <= 0 || cashSol < 0.05) return [];
  if (tradedOnce.size >= 42 && !(veryLate && tradedOnce.size < 24)) return [];

  const ranked: { mint: string; row: Ledger; vsPeak: number }[] = [];
  for (const [mint, row] of ledger) {
    if (tradedOnce.has(mint) || positions.has(mint) || busy.has(mint)) continue;
    if (row.completed || row.creatorSold) continue;
    if (row.peakPrice <= 0 || row.lastPrice <= 0) continue;
    if (row.reserveSol < minReserveSol) continue;
    if (row.buyers.size < minBuyers || row.tradeCount < 18) continue;
    if (slot - row.lastTradeSlot > 20) continue; // must be trading now
    if (!row.lastTradeWasBuy) continue;
    if (row.priorPrice > 0 && row.lastPrice < row.priorPrice * 1.012) continue;
    const vsPeak = row.lastPrice / row.peakPrice;
    if (vsPeak > maxVsPeak) continue;
    ranked.push({ mint, row, vsPeak });
  }
  // Deepest discount first; mint name breaks ties so runs stay identical.
  ranked.sort((a, b) => a.vsPeak - b.vsPeak || (a.mint < b.mint ? -1 : 1));

  const orders: any[] = [];
  for (const { mint, row } of ranked) {
    if (room <= 0) break;
    // Stake scales with liquidity, capped well under the 1%-of-reserve
    // per-batch limit and floored above the 0.01 SOL round-trip minimum.
    const stakeSol = Math.max(0.02, Math.min(0.05, row.reserveSol * 0.006));
    if (stakeSol > cashSol * 0.5) continue;
    const clientId = `buy-${nextOrder++}`;
    inFlight.set(clientId, mint);
    tradedOnce.add(mint);
    orders.push({
      side: 'buy',
      client_id: clientId,
      mint,
      quote_lamports: String(Math.floor(stakeSol * LAMPORTS_PER_SOL)),
      max_slippage_bps: 300,
    });
    room -= 1;
  }
  return orders;
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const text = line.trim();
  if (text === '') return;
  let message: any;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (message.type === 'hello') {
    if (message.caps?.max_open_positions) positionCap = message.caps.max_open_positions;
    if (message.caps?.max_orders_per_batch) orderCap = message.caps.max_orders_per_batch;
    return;
  }
  if (message.type === 'batch') {
    if (windowStartSlot < 0) windowStartSlot = message.slot;
    absorb(message);
    const exits = exitOrders(message.slot);
    const orders = exits.concat(entryOrders(message, exits.length));
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: message.seq, orders }) + '\n',
    );
  }
  // A 'done' line needs no reply; the harness flattens what is left.
});
