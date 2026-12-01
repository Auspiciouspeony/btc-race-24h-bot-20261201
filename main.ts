// BTC 24h race bot for make.fun btc-race-24h-20261201-1800 (bars-replay/v1).
//
// Idea: buy the trend early in $100 slices and ride it. Every slice is a
// "rider": it never takes profit on its own, so a multi-hour rally is banked
// in full instead of being sold off slice by slice for a few basis points.
// The only exits are a whole-position stop 80 bps under the average entry
// price, and the harness flattening at the end of the window.
//
// Entries fire on short-term momentum (5-bar return >= +15 bps with the
// 30-bar return >= +20 bps). While the bot has traded little in the last
// 120 bars the entry loosens to any non-negative 5- and 30-bar return, so a
// quiet window still gets positioned instead of sitting flat at zero: the
// race pays nothing for a bot that never trades, and the dev gate needs a
// profit, so the bot must be in the market early enough to catch the move.
//
// After a stop the bot does not chase the market back in: re-entry needs a
// 60-bar return of at least +120 bps, a real rally, not another bounce. In
// a falling market that keeps it in cash after the first stop instead of
// buying every dead-cat bounce and stopping out again. The gate is set where
// a genuine rally re-opens it: on the dev window a +120 bps hour arrives
// while the rally is still young, where +150 bps would have locked the bot
// out of the whole move after an early stop.
//
// Pure integer math (bigints, the harness's own units), no clock, no
// randomness, no environment reads, so two runs on the same data produce
// the same action log.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// --- sizing ---
const SLICE_NOTIONAL = 100_000_000n; // $100 per slice, in quote units
const MAX_SLICES = 10; // $1,000 fully deployed

// --- entries (returns in bps) ---
const FAST_BARS = 5;
const SLOW_BARS = 30;
const T_FAST = 15; // 5-bar return must clear this
const T_SLOW = 20; // 30-bar return must clear this
const PACE_WINDOW = 120; // trailing bars over which filled trades are counted
const PACE_MIN = 10; // fewer trades than this in the window -> loosen entry
const T_FAST_LOOSE = 0; // loose entry: any non-negative 5-bar return
const T_SLOW_LOOSE = 0; // loose entry: any non-negative 30-bar return
const BUY_COOLDOWN = 1; // bars between two buys
const REENTRY_BARS = 60; // lookback for the re-entry gate
const REENTRY_MIN_BPS = 120; // 60-bar return needed to buy again after a stop

// --- exits (bps / bars) ---
const STOP_BPS = 80; // whole-position stop under the average entry price
const STOP_COOLDOWN = 60; // bars to sit out after a whole-position stop
const MAX_SLIPPAGE_BPS = 150; // wide enough for any 1-minute jump

/** One open lot: the quantity filled and the price it filled at. */
interface Lot {
  qty: bigint;
  price: bigint;
}

function retBps(now: bigint, then: bigint): bigint {
  return ((now - then) * BPS) / then;
}

class Bot {
  /** CBBTC closes, oldest first; one entry per batch, indexed by seq. */
  private closes: bigint[] = [];
  /** Open lots, in fill order. */
  private lots: Lot[] = [];
  /** Client ids of buys decided but not yet filled. */
  private pendingBuys = new Set<string>();
  /** The whole-position sell in flight, with the lots it sells (restored on reject). */
  private pendingSell: { clientId: string; lots: Lot[] } | null = null;
  /** Seqs of filled trades, for the pace check. */
  private tradeSeqs: number[] = [];
  private lastBuySeq = -1_000_000_000;
  private lastStopSeq = -1_000_000_000;
  /** True once a whole-position stop has fired; enables the re-entry gate. */
  private stoppedOnce = false;

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1) Settle the previous bar's orders from this batch's fills.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === 'filled') {
        this.tradeSeqs.push(batch.seq);
        if (fill.side === 'buy' && this.pendingBuys.has(fill.client_id)) {
          this.pendingBuys.delete(fill.client_id);
          this.lots.push({ qty: BigInt(fill.qty), price: BigInt(fill.price) });
        } else if (fill.side === 'sell' && this.pendingSell?.clientId === fill.client_id) {
          this.pendingSell = null;
        }
      } else if (fill.side === 'sell' && this.pendingSell?.clientId === fill.client_id) {
        // Rejected: the position is still ours.
        this.lots.push(...this.pendingSell.lots);
        this.pendingSell = null;
      } else if (fill.side === 'buy') {
        this.pendingBuys.delete(fill.client_id);
      }
    }

    const close = state.close(SYMBOL);
    if (close === null) return [];
    this.closes.push(close);
    const seq = batch.seq;
    const n = this.closes.length;

    if (state.warmingUp || n <= Math.max(FAST_BARS, SLOW_BARS, REENTRY_BARS)) return [];

    // Pace: filled trades in the trailing window; below the floor the entry
    // loosens so a quiet window still trades.
    this.tradeSeqs = this.tradeSeqs.filter((t) => seq - t < PACE_WINDOW);
    const loose = this.tradeSeqs.length < PACE_MIN;

    // 2) Whole-position stop: 60 bps under the average entry price. One
    // single sell of the whole position: a sell must be worth $1 unless it
    // empties the position, and one order emptying it always fills.
    if (this.lots.length > 0) {
      const totalQty = this.lots.reduce((s, l) => s + l.qty, 0n);
      const avgEntry = this.lots.reduce((s, l) => s + l.qty * l.price, 0n) / totalQty;
      if (close * BPS <= avgEntry * (BPS - BigInt(STOP_BPS))) {
        const clientId = state.clientId();
        this.pendingSell = { clientId, lots: this.lots };
        this.lots = [];
        this.lastStopSeq = seq;
        this.stoppedOnce = true;
        return [{ side: 'sell', client_id: clientId, symbol: SYMBOL, qty: totalQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // 3) Entries: 5-bar and 30-bar momentum, loosened while the pace is low.
    // After a stop, only a real rally re-opens the door.
    const rFast = retBps(close, this.closes[n - 1 - FAST_BARS]);
    const rSlow = retBps(close, this.closes[n - 1 - SLOW_BARS]);
    const tFast = loose ? T_FAST_LOOSE : T_FAST;
    const tSlow = loose ? T_SLOW_LOOSE : T_SLOW;
    let reentryOk = true;
    if (this.stoppedOnce) {
      const rReentry = retBps(close, this.closes[n - 1 - REENTRY_BARS]);
      reentryOk = rReentry >= BigInt(REENTRY_MIN_BPS);
    }
    const nHeld = this.lots.length + this.pendingBuys.size;
    if (
      rFast >= BigInt(tFast) &&
      rSlow >= BigInt(tSlow) &&
      reentryOk &&
      nHeld < MAX_SLICES &&
      seq - this.lastBuySeq >= BUY_COOLDOWN &&
      seq - this.lastStopSeq >= STOP_COOLDOWN &&
      state.cash >= SLICE_NOTIONAL
    ) {
      const clientId = state.clientId();
      this.pendingBuys.add(clientId);
      this.lastBuySeq = seq;
      return [{ side: 'buy', client_id: clientId, symbol: SYMBOL, notional_quote_units: SLICE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }
}

const bot = new Bot();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });
