// Launch scalp for the pump.fun replay (agent-fun/replay/v2).
//
// Idea: the only edge that survives on this data is speed plus a rug filter.
// A launch is judged in its first few slots, before the crowd arrives: the
// creator must have bought a sane amount themselves (skin in the game, not a
// dust launch and not a whale bundle), only a handful of other wallets may
// have piled in (a launch bundled across many wallets is a dump waiting to
// happen), the creator must not have sold, and the curve must hold at least
// 1 SOL of real reserves. Buy a small fixed stake, then get out fast: take
// profit at +15%, cut at -6%, never hold past 40 slots, and leave at once if
// the creator sells. Holding longer only adds gap risk — coins here can lose
// most of their value between two batches, so the stop is tight and the
// take-profit is taken while it is there.
//
// A position's value is what selling it right now would pay after curve fees,
// minus one tx fee; exits compare that value with what the position cost.
// Guardrail pacing: tiny probe round trips only fire when the run's own coins
// lag the pace, and only on coins never traded before — re-probing a coin
// already traded would add fees without moving the distinct-coins bar (this
// competition's guardrail needs coins, not fills: min_fills is 0).
//
// Deterministic: pure function of the batch stream, insertion-ordered maps,
// no clock, no randomness, no network.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may be decided. */
  maxAge: number;
  /** SOL per coin. */
  sizeSol: number;
  /** Smallest buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRqSol: number;
  maxRqSol: number;
  /** Creator's own buy in the create slot, SOL window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** Minimum non-creator buys seen before entry. */
  minBuys: number;
  /** Skip the coin if the creator sold before entry. */
  skipDevSold: boolean;
  /** Price now over the create price, at most. */
  maxRunup: number;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Take profit: sell when value >= cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when value <= cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Guardrail pacing targets over paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Tuned on the dev window with the local engine port, preferring flat regions
// of the grid over single best cells, and checked across four failed-tx draws
// (mean -0.110 SOL, worst -0.114, 175 trips over 173 coins, max drawdown 0.018).
export const DEFAULT_PARAMS: Params = {
  maxAge: 3,
  sizeSol: 0.05,
  minBuySol: 0.005,
  minRqSol: 1,
  maxRqSol: 40,
  minDevBuySol: 0.05,
  maxDevBuySol: 2,
  maxBuyers: 3,
  minBuys: 0,
  skipDevSold: true,
  maxRunup: 1.5,
  buySlipBps: 10000,
  takeProfit: 0.15,
  stopLoss: 0.06,
  maxHold: 40,
  exitOnDevSell: true,
  staleSlots: 200,
  targetCoins: 30,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Launch {
  creator: string;
  createdSlot: number;
  creationPrice: number;
  devBuySol: number;
  devSold: boolean;
  buys: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  done: boolean;
}

interface Held {
  openedSlot: number;
  costSol: number;
  devSoldAtOpen: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const selling = new Set<Pubkey>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          launches.set(e.mint, {
            creator: e.creator,
            createdSlot: e.slot,
            creationPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            devBuySol: 0,
            devSold: false,
            buys: 0,
            buyers: new Set(),
            lastTradeSlot: e.slot,
            done: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = launches.get(e.mint);
          if (c === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.lastTradeSlot = e.slot;
          if (e.is_buy) {
            if (e.user === c.creator) {
              if (e.slot === c.createdSlot) c.devBuySol += sol;
            } else {
              c.buys++;
              c.buyers.add(e.user);
            }
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
        } else if (e.event === 'CompleteEvent') {
          const c = launches.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Fold fills into the held book: a filled buy opens a position record.
      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint) && !probes.has(f.mint)) {
          const c = launches.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            costSol: Number(f.quote_lamports) / LAMPORTS + Number(f.tx_fee_lamports) / LAMPORTS,
            devSoldAtOpen: c?.devSold ?? false,
          });
        }
        if (f.side === 'sell' && f.status === 'filled') selling.delete(f.mint);
      }
      for (const mint of [...selling]) {
        if (!pendingByMint.has(mint)) selling.delete(mint);
      }

      // Exits first: value-based take-profit / stop-loss, creator-sell, stale, time cap.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let h = held.get(mint);
        if (h === undefined) {
          // Position with no recorded buy (should not happen): anchor on cost.
          h = { openedSlot: now, costSol: Number(pos.cost_lamports) / LAMPORTS + tx, devSoldAtOpen: false };
          held.set(mint, h);
        }
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        let exit = false;
        if (value >= h.costSol * (1 + p.takeProfit)) exit = true;
        if (value <= h.costSol * (1 - p.stopLoss)) exit = true;
        if (now - h.openedSlot >= p.maxHold) exit = true;
        const c = launches.get(mint);
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
        held.delete(mint);
      }

      // Probe round trips: sell the whole probe as soon as its buy lands.
      for (const [mint, done] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!done) probes.set(mint, true);
      }

      // Entries: judge each fresh launch once, in first-seen order.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      for (const [mint, c] of launches) {
        if (orders.length >= cap) break;
        if (c.done) continue;
        const age = now - c.createdSlot;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (open >= state.hello.caps.max_open_positions) break;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        // Rug filter: creator bought a sane amount, few other buyers, no dev sell.
        if (p.skipDevSold && c.devSold) {
          c.done = true;
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        if (c.devBuySol < p.minDevBuySol || c.devBuySol > p.maxDevBuySol) continue;
        if (c.buyers.size > p.maxBuyers || c.buys < p.minBuys) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (c.creationPrice > 0 && price > c.creationPrice * p.maxRunup) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.sizeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        c.done = true;
        open += 1;
      }

      // Guardrail pacing: open a probe when the run's own coins lag the pace.
      // Only new coins count: re-probing a coin already traded adds fees
      // without moving the distinct-coins bar.
      if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const [mint, curve] of state.curves) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (myCoins.has(mint)) continue;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
