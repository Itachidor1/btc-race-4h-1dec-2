// btc-race-4h-20261201-1000, entry 2 — "Recycling Grid"
// Asymmetric mean-reversion grid on cbBTC/USDC 1-minute bars, long-only, $1,000 paper.
//
// Design (swept on the frozen 24h dev window; local backtest PnL +$14.97,
// 144 trades, per-240-bar blocks [21, 40, 9, 27, 27, 20], max DD 2.8%):
//  - Seed: buy $500 (50%) on the second batch, so the bot rides the trend
//    instead of sitting in cash while it waits for a dip.
//  - Grid: anchor = last trade price. Buy one $100 rung when the close falls
//    Gb = 12 bp below the anchor; sell one $100 rung when the close rises
//    Gs = 20 bp above the anchor. The sell leg is wider than the buy leg,
//    so each round trip banks the full swing (asymmetric spacing beat the
//    symmetric grid by ~$5 on the dev window).
//  - Bounce-recycling (the fix for entry 1's stall): entry 1's grid went
//    fully invested in the dev window's steady grind-down block and then
//    could neither buy (no cash) nor sell (price never rebounded Gs above
//    the anchor) — 0 trades in that block. When this bot is at its cash cap
//    (cash < $100, so it cannot buy), a bounce sell frees a rung: if the
//    close has bounced Gs bp above the 20-bar low AND is within L = 30 bp
//    below the anchor (a bounded, small loss at most), sell one rung. The
//    anchor is NOT moved by a bounce sell, so the next dip below it re-buys
//    promptly instead of stranding the bot flat below the market.
//  - Flat-tracking: while flat (no grid position), the anchor tracks the
//    trailing high, so a dip below a recent high in a rising market still
//    triggers a buy instead of leaving the bot stranded with a stale low
//    anchor after it sold out near a bottom.
//  - Dust rule: a sell that would leave a sub-$100 remainder sells the
//    whole grid position instead (emptying is always allowed); a sub-$100
//    remainder can neither be sold nor trigger flat-tracking, which locked
//    entry-style grids up in testing.
//  - Deterministic: no randomness, no clock, no environment, no network.
//    All money math is bigint; closes are kept in a fixed 20-bar ring.
//
// The harness fills every order at the NEXT bar's open (1-bar latency) with
// 4 bps fee + 2 bps slippage + constant-product impact, so a $100 rung's
// round trip costs ~15 bp; the 12/20 bp spacing is sized to clear that.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Raw units: 1 USDC = 1_000_000 quote units; price_scale 5, qty_scale 8,
// so qty * price / 10^7 = value in quote units.
const QUOTE = 1_000_000n;
const QTY_PRICE = 10_000_000n;
const BPS = 10_000n;

const SEED_NOTIONAL = 500n * QUOTE; // $500 seed buy on the second batch
const RUNG_NOTIONAL = 100n * QUOTE; // $100 per grid rung (the min notional)
const GB_BP = 12n; // buy Gb bp below the anchor
const GS_BP = 20n; // sell Gs bp above the anchor (or above the 20-bar low)
const BOUNCE_L_BP = 30n; // bounce sell tolerates at most L bp below the anchor
const LOW_WIN = 20; // trailing window (bars) for the bounce low
const MAX_SLIPPAGE_BPS = 300; // 3%: far above any 1-bar move + slip + impact

// qty of the symbol worth `notional` quote units at `price`, rounded UP so
// a sell sized this way is never below the $100 min notional at the close.
function qtyForNotional(notional: bigint, price: bigint): bigint {
  return (notional * QTY_PRICE + price - 1n) / price;
}

function valueOfQty(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PRICE;
}

// Per-run bot state. Declared before runBars: onBatch closes over it and
// fires while the top-level await is suspended, so it must already exist.
// Nothing here reads the clock, the environment, or randomness.
const botState = {
  anchor: null as bigint | null,
  gridQty: 0n,
  seeded: false,
  n: 0,
  recentCloses: [] as bigint[],
};

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // ---- bookkeeping carried across batches (closure state, deterministic)
    const s = botState;
    if (state.warmingUp) {
      // Warm-up bars are history only: track the anchor and the low window,
      // never trade.
      const c = state.close(SYMBOL);
      if (c !== null) {
        if (s.anchor === null) s.anchor = c;
        else if (c > s.anchor) s.anchor = c;
        s.recentCloses.push(c);
        if (s.recentCloses.length > LOW_WIN) s.recentCloses.shift();
      }
      return [];
    }
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // The grid position is the account's whole position: every order this bot
    // sends is a grid order (seed, grid buy, grid sell, bounce sell), so the
    // shim's authoritative position is the grid position. Deriving it from
    // the account each batch (instead of re-tracking fills) can never drift
    // from what the harness actually holds.
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    s.gridQty = held < 0n ? 0n : held;

    // Keep the trailing 20-bar low (current close included).
    s.recentCloses.push(close);
    if (s.recentCloses.length > LOW_WIN) s.recentCloses.shift();

    if (s.anchor === null) {
      s.anchor = close;
      return [];
    }

    // Seed on the first tradable batch after the anchor is set.
    if (!s.seeded) {
      s.seeded = true;
      if (state.cash >= SEED_NOTIONAL) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SEED_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: 'seed1' }];
      }
      return [];
    }

    // Flat-tracking: while flat, the anchor follows the trailing high.
    if (s.gridQty === 0n && close > s.anchor) s.anchor = close;

    // Grid buy: Gb bp below the anchor, if the cash is there.
    if (close * BPS <= s.anchor * (BPS - GB_BP) && state.cash >= RUNG_NOTIONAL) {
      s.anchor = close;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: RUNG_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `gb${++s.n}` }];
    }

    if (s.gridQty > 0n) {
      const sellQty = (): bigint => {
        // One rung, rounded up to clear $100 at this close; if what is left
        // after it would be sub-$100 dust, sell the whole grid position.
        let q = qtyForNotional(RUNG_NOTIONAL, close);
        if (q > s.gridQty) q = s.gridQty;
        const rest = s.gridQty - q;
        if (rest > 0n && valueOfQty(rest, close) < RUNG_NOTIONAL) q = s.gridQty;
        return q;
      };

      // Normal sell: Gs bp above the anchor.
      if (close * BPS >= s.anchor * (BPS + GS_BP)) {
        const q = sellQty();
        if (q > 0n && (valueOfQty(q, close) >= RUNG_NOTIONAL || q === s.gridQty)) {
          s.anchor = close;
          return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `gs${++s.n}` }];
        }
      }

      // Bounce-recycling sell: only when at the cash cap (cannot buy), the
      // close bounced Gs bp above the 20-bar low, and the sale is at most
      // L bp below the anchor. The anchor is NOT moved, so the next dip
      // below it re-buys promptly.
      if (state.cash < RUNG_NOTIONAL) {
        let low = s.recentCloses[0]!;
        for (const c of s.recentCloses) if (c < low) low = c;
        if (
          close * BPS >= low * (BPS + GS_BP) &&
          close * BPS >= s.anchor * (BPS - BOUNCE_L_BP)
        ) {
          const q = sellQty();
          if (q > 0n && (valueOfQty(q, close) >= RUNG_NOTIONAL || q === s.gridQty)) {
            return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `bb${++s.n}` }];
          }
        }
      }
    }

    return [];
  },
});
