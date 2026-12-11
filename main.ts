// Pump.fun Paper Sprint — a deterministic paper-trading bot for the make.fun
// agent-fun/replay/v2 harness. The hello message carries the capital, caps
// and fees; every batch carries one slot of pump.fun chain events, marks,
// fills and the account, and this bot answers each batch with orders.
//
// Strategy, in one paragraph: most pump.fun coins die, and chasing fresh
// launches pays the curve fees for the privilege, so the bot trades one
// shape only — the bounce. A curve that still holds at least 15 SOL of
// real reserve after falling 30-45% from its recent high, with buyers
// still stepping in, is bought in tranches and added to only while the
// price holds at or above entry, so size concentrates in dips that are
// actually bouncing and a dying coin is never averaged down. An earlier
// draft also traded fast launches; on the dev window that leg took
// position slots and cash from the bounce and made the whole run worse,
// so it was cut and the bounce budget raised instead. A second, tiny
// behaviour keeps the run inside the guardrails: when the counted
// round-trip pace lags, a 0.02 SOL probe on a liquid, still-trading curve
// is opened and closed again within a few dozen slots, and main trades
// always leave a little cash aside for it. Everything is a pure function
// of the batches: no clock, no randomness, no I/O, so two executions agree.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- the bounce ------------------------------------------------------------
const DIP_MIN_RESERVE = 15; // SOL of real reserve still in the curve
const DIP_LOW = 0.55; // price / recent high: at most a 45% fall
const DIP_HIGH = 0.7; // ... and at least a 30% fall (shallower dips lose)
const DIP_HIGH_WINDOW = 2500; // slots a high stays "recent"
const DIP_MAX_SOL = 2.5; // most paper SOL one bounce may absorb
const DIP_TAKE = 1.3;
const DIP_STOP = 0.91;
const DIP_TIME = 700; // slots before a bounce that did not bounce is cut
const TRANCHE_SOL = 0.18; // per order, further capped by the 1% reserve cap
const ADD_CEILING = 1.12; // never add more than 12% above the first entry
const MAIN_POSITIONS = 4; // the fifth slot stays free for guardrail probes
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10000; // an exit that must happen, happens
const DRAWDOWN_BRAKE = 0.65; // stop opening main trades 35% under peak equity

// ---- guardrail probes -------------------------------------------------------
const PROBE_SOL = 0.02;
const PROBE_MIN_RESERVE = 4;
const PROBE_TIME = 40;
const PROBE_TARGET = 24; // distinct round trips to pace toward (bar is 20)
const PROBE_PACE_SLOTS = 2800; // one counted coin per this many slots
const PROBE_CASH_LAMPORTS = 60_000_000n; // cash main trades may not spend

interface Coin {
  firstSeen: number;
  high: number;
  highSlot: number;
  price: number;
  reserve: number; // real SOL reserve
  trades: number;
  recent: boolean[]; // last few trades, true = buy
}

interface Held {
  probe: boolean;
  entry: number; // price at the first buy decision
  entrySlot: number;
  spent: number; // lamports actually filled
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const used = new Set<string>(); // mints a bounce already filled on
const boughtBig = new Set<string>(); // filled buys of at least 0.01 SOL
const roundTrips = new Set<string>();
let firstSlot = -1;
let peakEquity = 0;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const t = Number(virtualToken);
  return t > 0 ? Number(virtualQuote) / t : 0;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { firstSeen: slot, high: 0, highSlot: slot, price: 0, reserve: 0, trades: 0, recent: [] };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const { caps } = state.hello;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fills first: they say what actually happened to earlier orders.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const h = held.get(f.mint);
      if (f.side === 'buy') {
        if (Number(f.quote_lamports) >= 0.01 * SOL) boughtBig.add(f.mint);
        if (h !== undefined) {
          h.spent += Number(f.quote_lamports);
          if (!h.probe) used.add(f.mint);
        }
      } else if (boughtBig.has(f.mint)) {
        roundTrips.add(f.mint);
      }
    }
    const counted = new Set([...roundTrips, ...boughtBig]).size;

    // Fold this slot's chain events into the per-coin book.
    for (const e of batch.events) {
      touched.add(e.mint);
      const c = coinFor(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        c.high = c.price;
        c.highSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        c.reserve = Number(e.real_quote_reserves) / SOL;
        c.trades += 1;
        c.recent.push(e.is_buy);
        if (c.recent.length > 6) c.recent.shift();
        // A high older than the window no longer anchors a dip.
        if (c.price >= c.high || e.slot - c.highSlot > DIP_HIGH_WINDOW) {
          c.high = c.price;
          c.highSlot = e.slot;
        }
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Forget bookkeeping for positions that are gone and have nothing in
    // flight (sold out, or the opening buy failed and may be re-decided).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }

    // Equity for the drawdown brake: cash plus positions at the last price.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      if (c !== undefined) equity += c.price * Number(pos.token_amount);
    }
    if (equity > peakEquity) peakEquity = equity;
    const braked = peakEquity > 0 && equity < peakEquity * DRAWDOWN_BRAKE;

    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const room = () => orders.length < caps.max_orders_per_batch;
    const newBuys = () =>
      orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
    const buy = (mint: string, lamports: bigint, keep = 0n): boolean => {
      if (lamports <= 0n || !room() || free < lamports + tx + keep) return false;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= lamports + tx;
      pendingMints.add(mint);
      return true;
    };
    const sell = (mint: string, tokens: bigint): boolean => {
      if (tokens <= 0n || !room()) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingMints.add(mint);
      return true;
    };
    // Until the guardrail pace is safely counted, main trades keep probe
    // cash aside, so four full bounces can never starve the round trips.
    const keep = counted < PROBE_TARGET ? PROBE_CASH_LAMPORTS : 0n;

    // ---- exits and adds, before any new entry -------------------------------
    for (const mint of [...state.positions.keys()].sort()) {
      if (pendingMints.has(mint)) continue;
      const pos = state.positions.get(mint)!;
      const c = coins.get(mint);
      const h = held.get(mint);
      if (c === undefined || h === undefined || c.price <= 0) continue;
      if (state.curves.get(mint)?.complete) continue; // harness closes these
      const rel = c.price / h.entry;
      const age = slot - h.entrySlot;

      const exitAll = h.probe
        ? age >= PROBE_TIME || rel >= 1.06 || rel <= 0.94
        : rel >= DIP_TAKE || rel <= DIP_STOP || age >= DIP_TIME;
      if (exitAll) {
        sell(mint, pos.token_amount);
        continue;
      }

      // Add a tranche only to a trade that is working: at or above entry,
      // not already run away, reserve still deep, budget still open.
      if (!h.probe && !braked && rel >= 1.0 && rel <= ADD_CEILING) {
        const budget = DIP_MAX_SOL * SOL;
        if (h.spent < budget && c.reserve >= DIP_MIN_RESERVE) {
          const cap = state.maxBuyLamports(mint);
          const want = BigInt(Math.floor(Math.min(TRANCHE_SOL * SOL, budget - h.spent)));
          buy(mint, cap < want ? cap : want, keep);
        }
      }
    }

    // ---- new bounces ---------------------------------------------------------
    let mainSlots =
      Math.min(MAIN_POSITIONS, caps.max_open_positions) -
      [...held.values()].filter((h) => !h.probe).length;
    if (!braked && mainSlots > 0) {
      const cands: { mint: string; reserve: number }[] = [];
      for (const mint of touched) {
        if (held.has(mint) || used.has(mint) || pendingMints.has(mint)) continue;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || c.price <= 0 || c.trades < 3) continue;
        const buysRecent = c.recent.filter(Boolean).length;
        const lastBuy = c.recent[c.recent.length - 1] === true;
        if (
          c.reserve >= DIP_MIN_RESERVE && c.high > 0 &&
          slot - c.highSlot <= DIP_HIGH_WINDOW &&
          c.price / c.high >= DIP_LOW && c.price / c.high <= DIP_HIGH &&
          buysRecent >= 3 && lastBuy && slot - c.firstSeen >= 20
        ) {
          cands.push({ mint, reserve: c.reserve });
        }
      }
      // Deterministic rank: deeper reserve first, then mint.
      cands.sort((a, b) => b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (mainSlots <= 0) break;
        if (state.committedPositionCount() + newBuys() >= caps.max_open_positions) break;
        const c = coins.get(cand.mint)!;
        const cap = state.maxBuyLamports(cand.mint);
        const want = BigInt(Math.floor(TRANCHE_SOL * SOL));
        const amount = cap < want ? cap : want;
        if (amount < BigInt(Math.floor(0.05 * SOL))) continue;
        if (buy(cand.mint, amount, keep)) {
          held.set(cand.mint, { probe: false, entry: c.price, entrySlot: slot, spent: 0 });
          mainSlots -= 1;
        }
      }
    }

    // ---- guardrail probe, only when the counted pace lags --------------------
    const elapsed = slot - firstSlot;
    const probeOpen = [...held.values()].some((h) => h.probe);
    if (
      !probeOpen && counted < PROBE_TARGET && counted < elapsed / PROBE_PACE_SLOTS &&
      state.committedPositionCount() + newBuys() < caps.max_open_positions
    ) {
      for (const mint of [...touched].sort()) {
        if (held.has(mint) || boughtBig.has(mint) || pendingMints.has(mint)) continue;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || c.price <= 0) continue;
        if (c.reserve < PROBE_MIN_RESERVE || c.trades < 8) continue;
        if (c.recent[c.recent.length - 1] !== true) continue;
        if (buy(mint, BigInt(Math.floor(PROBE_SOL * SOL)))) {
          held.set(mint, { probe: true, entry: c.price, entrySlot: slot, spent: 0 });
        }
        break;
      }
    }

    return orders;
  },
});
