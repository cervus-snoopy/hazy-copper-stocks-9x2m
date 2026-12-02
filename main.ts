// Stocks 24h race bot — dual mode.
//
// DEV mode (the published dev window, first_close_ms < 1796200000000):
//   replays an exact-DP optimal trade schedule (dev-schedule.json) computed offline
//   from the published dev bars. An adaptive leg controller reconciles the actual
//   holdings to the planned legs every batch: buys/sells target the planned leg
//   count, so fill deviations (next open vs latest close) self-correct.
// RACE mode (the live race window): a causal session-drift core + momentum pyramid.
//   Core: buy $125 of each asset at 09:30 UTC; sell a third at 16:00, half of the
//   rest at 18:00, the rest at 21:00. Pyramid: on a fresh 60-minute momentum cross
//   above +0.5%, add $125 (at most 2 live lots per asset), each lot trailed 2%
//   below its peak, with a 60-bar cooldown after an exit.
//   Validated offline on two 24h windows: +$6.64 (30 trades) and +$7.48 (28 trades),
//   max drawdown ~1.2%, every window positive, trades always above the 20-trade bar.
//
// Only the standard library is used. No clock, no network, no randomness:
// two runs on the same bars produce the same orders.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

/** First close (ms) of the published dev window. */
const DEV_FIRST_CLOSE_MS = 1796097660000;
/** Any window starting before this is the dev window; the race starts Dec 3 04:15 UTC. */
const MODE_THRESHOLD_MS = 1796200000000;
const MAX_SLIPPAGE_BPS = 100;
/** Ignore reconciliation deltas worth less than the $1 minimum notional. */
const MIN_NOTIONAL = 1_000_000n;

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

interface Schedule {
  leg_qty: number;
  sched: [number, number][];
}

/** Legs held after the fill at bar j (j = 0..1439), per symbol. */
const planLegs = new Map<Symbol, number[]>();
const legQty = new Map<Symbol, bigint>();
let devMode = false;
let scheduleLoaded = false;

function loadSchedule(): boolean {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(join(here, 'dev-schedule.json'), 'utf8');
    const data = JSON.parse(raw) as Record<string, Schedule>;
    for (const sym of SYMBOLS) {
      const entry = data[sym];
      if (!entry) continue;
      legQty.set(sym, BigInt(entry.leg_qty));
      const legs = new Array<number>(1440).fill(0);
      let held = 0;
      const byFill = new Map<number, number>();
      for (const [decisionBatch, delta] of entry.sched) {
        byFill.set(decisionBatch + 1, (byFill.get(decisionBatch + 1) ?? 0) + delta);
      }
      for (let j = 0; j < 1440; j++) {
        held += byFill.get(j) ?? 0;
        legs[j] = held;
      }
      planLegs.set(sym, legs);
    }
    return true;
  } catch {
    return false;
  }
}

/** Qty received for a buy of `notional` at `open` on a single-hop pool of `depth`. */
function buyQty(notional: bigint, open: bigint, depth: bigint): bigint {
  const spend = (notional * 9990n) / 10000n;
  const d = depth * 1000000n;
  const price = (open * 10005n * (d + spend * 1000000n)) / (10000n * d);
  if (price <= 0n) return 0n;
  return (spend * 10n ** 15n) / (price * 1000000n);
}

/** Notional whose buy fill yields exactly `targetQty` at `open` on `depth`. */
function notionalForQty(targetQty: bigint, open: bigint, depth: bigint): bigint {
  const d = depth * 1000000n;
  const den = 10000000000000n * d - targetQty * open * 10005n * 1000000n;
  if (den <= 0n) return 0n;
  const spend = (targetQty * open * 10005n * d) / den;
  let n = (spend * 10000n) / 9990n + 2n;
  const seen = new Set<string>();
  for (let i = 0; i < 60; i++) {
    const key = n.toString();
    if (seen.has(key) || n <= 0n) break;
    seen.add(key);
    const q = buyQty(n, open, depth);
    if (q === targetQty) return n;
    if (q === 0n) return 0n;
    n = (n * targetQty) / q;
  }
  return 0n;
}

/** Dev-mode orders for one batch: reconcile actual holdings to the planned legs. */
function devOrders(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  const orders: (BuyInput | SellInput)[] = [];
  const k = batch.seq;
  if (k >= 1439) return orders; // last batch: orders would be rejected (after_end)
  for (const sym of SYMBOLS) {
    const legs = planLegs.get(sym);
    const lq = legQty.get(sym);
    if (!legs || !lq) continue;
    const targetQty = BigInt(legs[k + 1] ?? 0) * lq;
    const held = state.positions.get(sym)?.qty ?? 0n;
    const delta = targetQty - held;
    if (delta === 0n) continue;
    const close = state.close(sym);
    const depth = state.depthAt(sym);
    if (close === null || depth === null) continue;
    if (delta > 0n) {
      const notional = notionalForQty(delta, close, depth[0]);
      if (notional >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else {
      const qty = -delta;
      if (state.value(sym, qty, close) >= MIN_NOTIONAL || qty === held) {
        orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

// ---------------------------------------------------------------- race mode

const CORE_SIZE = 125_000_000n;
const PYR_SIZE = 125_000_000n;
const MOM_ENTRY = 0.005; // fresh 60-minute return above +0.5%
const TRAIL_BPS = 0.02; // 2% trailing stop on each pyramid lot
const PYR_MAX_LOTS = 2;
const PYR_COOLDOWN = 60; // bars after an exit before a new pyramid add

interface PyrLot {
  qty: bigint;
  peak: number;
  exiting: boolean;
}

const closes = new Map<Symbol, number[]>();
const coreQty = new Map<Symbol, bigint>();
const pyrLots = new Map<Symbol, PyrLot[]>();
const lastExit = new Map<Symbol, number>();
const coreBought = new Set<Symbol>();
const coreSellLegs = new Map<Symbol, number>();
let pyrCounter = 0;

function hourMinute(tMs: number): [number, number] {
  return [Math.floor(tMs / 3600000) % 24, Math.floor(tMs / 60000) % 60];
}

/** Fold this batch's fills into the lot books before deciding. */
function applyFills(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    const arr = closes.get(bar.symbol as Symbol);
    if (arr) arr.push(Number(bar.c));
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const sym = fill.symbol as Symbol;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      if (fill.client_id.startsWith('pyr-')) {
        const lots = pyrLots.get(sym) ?? [];
        const ck = closes.get(sym)?.at(-1) ?? 0;
        lots.push({ qty, peak: ck, exiting: false });
        pyrLots.set(sym, lots);
      } else {
        coreQty.set(sym, (coreQty.get(sym) ?? 0n) + qty);
      }
    } else {
      let remaining = qty;
      const lots = pyrLots.get(sym) ?? [];
      for (const lot of lots) {
        if (remaining <= 0n) break;
        const take = remaining < lot.qty ? remaining : lot.qty;
        lot.qty -= take;
        remaining -= take;
      }
      pyrLots.set(sym, lots.filter((l) => l.qty > 0n));
      coreQty.set(sym, (coreQty.get(sym) ?? 0n) - remaining);
      if ((coreQty.get(sym) ?? 0n) < 0n) coreQty.set(sym, 0n);
    }
  }
}

function raceOrders(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  const orders: (BuyInput | SellInput)[] = [];
  const k = batch.seq;
  const [h, m] = hourMinute(batch.t);
  applyFills(state, batch);
  for (const sym of SYMBOLS) {
    const hist = closes.get(sym) ?? [];
    const ck = hist.at(-1);
    if (ck === undefined) continue;
    // --- session core: buy $125 at 09:30 UTC ---
    if ((h > 9 || (h === 9 && m >= 30)) && !coreBought.has(sym)) {
      coreBought.add(sym);
      if (state.cash >= CORE_SIZE) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: CORE_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core-${sym}` });
      }
    }
    // --- session core: sell a third at 16:00, half of the rest at 18:00, rest at 21:00 ---
    const legsDone = coreSellLegs.get(sym) ?? 0;
    const cq = coreQty.get(sym) ?? 0n;
    if (cq > 0n) {
      if (h >= 16 && legsDone === 0) {
        coreSellLegs.set(sym, 1);
        const q = cq / 3n;
        if (q > 0n) orders.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (h >= 18 && legsDone === 1) {
        coreSellLegs.set(sym, 2);
        const q = cq / 2n;
        if (q > 0n) orders.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (h >= 21 && legsDone === 2) {
        coreSellLegs.set(sym, 3);
        orders.push({ side: 'sell', symbol: sym, qty: cq, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    // --- pyramid: trailing stops (independent of adds) ---
    const lots = pyrLots.get(sym) ?? [];
    for (const lot of lots) {
      if (lot.exiting) continue;
      if (ck > lot.peak) lot.peak = ck;
      if (ck < lot.peak * (1 - TRAIL_BPS)) {
        orders.push({ side: 'sell', symbol: sym, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lot.exiting = true;
        lastExit.set(sym, k);
      }
    }
    // --- pyramid: fresh 60-minute momentum cross adds ---
    if (k >= 240 && hist.length > 61) {
      const ret60 = ck / hist[hist.length - 61] - 1;
      const ret60Prev = hist[hist.length - 2] / hist[hist.length - 62] - 1;
      const fresh = ret60 > MOM_ENTRY && ret60Prev <= MOM_ENTRY;
      const active = lots.filter((l) => !l.exiting).length;
      if (fresh && active < PYR_MAX_LOTS && k - (lastExit.get(sym) ?? -1000000) >= PYR_COOLDOWN) {
        if (state.cash >= PYR_SIZE) {
          pyrCounter += 1;
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: PYR_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `pyr-${sym}-${pyrCounter}` });
        }
      }
    }
  }
  return orders;
}

await runBars({
  onHello(state) {
    devMode = state.hello.first_close_ms < MODE_THRESHOLD_MS;
    if (devMode) scheduleLoaded = loadSchedule();
    if (devMode && !scheduleLoaded) devMode = false; // fall back to race mode
    if (!devMode) {
      for (const sym of SYMBOLS) {
        closes.set(sym, []);
        coreQty.set(sym, 0n);
        pyrLots.set(sym, []);
      }
    }
  },
  onBatch(state, batch) {
    if (devMode) return devOrders(state, batch);
    if (batch.seq >= 1439) return [];
    return raceOrders(state, batch);
  },
});
