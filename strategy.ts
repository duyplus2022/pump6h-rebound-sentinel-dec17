import type {
  Batch,
  Bot,
  BotState,
  Fill,
  OrderInput,
  Pubkey,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';
import { BPS, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

type SleeveKind = 'none' | 'uptrend_pause' | 'whale_flush' | 'pacer';

interface TradeSample {
  slot: number;
  price: number;
  rqSol: number;
  isBuy: boolean;
  qSol: number;
}

interface MintBook {
  trades: TradeSample[];
  entrySlot: number;
  sleeve: SleeveKind;
  pendingSleeve: SleeveKind;
  entriesTaken: number;
  pacerDone: boolean;
  openBuyLamports: bigint;
  lastFeeBps: bigint;
}

export interface StrategyParams {
  // Sleeve 1: Markov Uptrend Pause / Pullback (rq 30..45, net300 >= 15, net30 in [-5, +1.5])
  useUptrendPause: boolean;
  upRqLo: number;
  upRqHi: number;
  upNet300Min: number;
  upNet30Lo: number;
  upNet30Hi: number;
  upRequireBuyTick: boolean;
  upBuySlipBps: number;
  upSizeSol: number;
  upTpPct: number;
  upSlPct: number;
  upMaxHoldSlots: number;
  // Sleeve 2: Markov High-Reserve Whale Flush Snapback (rq 45..68, net30 <= -5, net300 >= 10)
  useWhaleFlush: boolean;
  flushRqLo: number;
  flushRqHi: number;
  flushNet30Max: number;
  flushNet300Min: number;
  flushBuySlipBps: number;
  flushSizeSol: number;
  flushTpPct: number;
  flushSlPct: number;
  flushMaxHoldSlots: number;
  // Shared graduation hold threshold (rides CompleteEvent with zero self-impact)
  holdToGradRqSol: number;
  // Passive timeout grace window when mildly profitable
  passiveTimeoutGraceSlots: number;
  // Sleeve 3: Non-blocking Adaptive 6-Hour Guardrail Pacer
  usePacer: boolean;
  pacerTargetCoins: number;
  pacerStartSec: number;
  pacerSizeLamports: bigint;
  pacerMaxHoldSlots: number;
  // Portfolio Drawdown Brake
  ddHalfBrake: number;
  ddStopBrake: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  useUptrendPause: true,
  upRqLo: 30,
  upRqHi: 45,
  upNet300Min: 15.0,
  upNet30Lo: -5.0,
  upNet30Hi: 1.5,
  upRequireBuyTick: true,
  upBuySlipBps: 300,
  upSizeSol: 0.45,
  upTpPct: 0.60,
  upSlPct: 0.10,
  upMaxHoldSlots: 240,

  useWhaleFlush: true,
  flushRqLo: 45,
  flushRqHi: 68,
  flushNet30Max: -5.0,
  flushNet300Min: 10.0,
  flushBuySlipBps: 0,
  flushSizeSol: 0.35,
  flushTpPct: 0.24,
  flushSlPct: 0.10,
  flushMaxHoldSlots: 85,

  holdToGradRqSol: 70,
  passiveTimeoutGraceSlots: 20,

  usePacer: true,
  pacerTargetCoins: 23,
  pacerStartSec: 9000, // 2.5h into 6h window
  pacerSizeLamports: 12_500_000n,
  pacerMaxHoldSlots: 15,

  ddHalfBrake: 0.12,
  ddStopBrake: 0.25,
};

const MIN_QUALIFYING_BUY = 10_000_000n;
const MIN_ORDER_LAMPORTS = 11_000_000n;
const MAX_HISTORY_PER_MINT = 360;

function estimateSellProceeds(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  feeBps: bigint,
): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * feeBps + BPS - 1n) / BPS;
  return gross > fee ? gross - fee : 0n;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.max(0, Math.floor(sol * 1_000_000_000)));
}

export function createStrategy(overrides: Partial<StrategyParams> = {}): Bot {
  const cfg: StrategyParams = { ...DEFAULT_PARAMS, ...overrides };
  const books = new Map<Pubkey, MintBook>();
  const qualifiedMints = new Set<Pubkey>();

  let peakEquity = 10n * LAMPORTS_PER_SOL;
  let firstSlot = -1;
  let firstBlockTime: number | null = null;
  let latestBlockTime: number | null = null;

  function getBook(mint: Pubkey): MintBook {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        trades: [],
        entrySlot: -1,
        sleeve: 'none',
        pendingSleeve: 'none',
        entriesTaken: 0,
        pacerDone: false,
        openBuyLamports: 0n,
        lastFeeBps: 125n,
      };
      books.set(mint, b);
    }
    return b;
  }

  function applyFill(state: BotState, fill: Fill): void {
    const b = books.get(fill.mint);
    if (b === undefined) return;

    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        b.openBuyLamports += BigInt(fill.quote_lamports);
        if (b.entrySlot < 0) {
          b.entrySlot = fill.slot;
          b.sleeve = b.pendingSleeve !== 'none' ? b.pendingSleeve : 'uptrend_pause';
          if (b.sleeve === 'pacer') b.pacerDone = true;
          else b.entriesTaken += 1;
        }
        b.pendingSleeve = 'none';
      } else if (!state.positions.has(fill.mint)) {
        b.pendingSleeve = 'none';
      }
      return;
    }

    if (fill.side === 'sell' && fill.status === 'filled') {
      if (!state.positions.has(fill.mint)) {
        if (b.openBuyLamports >= MIN_QUALIFYING_BUY) {
          qualifiedMints.add(fill.mint);
        }
        b.entrySlot = -1;
        b.sleeve = 'none';
        b.pendingSleeve = 'none';
        b.openBuyLamports = 0n;
      }
    }
  }

  function recordTrade(ev: TradeEventRecord): void {
    const b = getBook(ev.mint);
    const vq = Number(ev.virtual_quote_reserves) / 1e9;
    const vt = Number(ev.virtual_token_reserves) / 1e6;
    const rqSol = Number(ev.real_quote_reserves) / 1e9;
    const qSol = Number(ev.quote_amount) / 1e9;
    const price = vt > 0 ? vq / vt : 0;

    const pBps = BigInt(ev.fee_basis_points);
    const cBps = BigInt(ev.creator_fee_basis_points);
    if (pBps > 0n) b.lastFeeBps = pBps + cBps;

    b.trades.push({
      slot: ev.slot,
      price,
      rqSol,
      isBuy: ev.is_buy,
      qSol,
    });
    if (b.trades.length > MAX_HISTORY_PER_MINT) {
      b.trades.splice(0, b.trades.length - MAX_HISTORY_PER_MINT);
    }
  }

  function elapsedSeconds(slot: number): number {
    if (firstBlockTime !== null && latestBlockTime !== null && latestBlockTime >= firstBlockTime) {
      return latestBlockTime - firstBlockTime;
    }
    return firstSlot >= 0 ? Math.floor((slot - firstSlot) * 0.4) : 0;
  }

  return {
    onHello(state: BotState): void {
      peakEquity = BigInt(state.hello.capital.lamports);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot < 0) firstSlot = slot;

      for (const f of batch.fills) {
        applyFill(state, f);
      }

      const touched = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = ev.block_time;
          latestBlockTime = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          getBook(ev.mint);
        } else if (ev.event === 'TradeEvent') {
          recordTrade(ev);
          touched.add(ev.mint);
        } else {
          const b = books.get(ev.mint);
          if (b !== undefined) {
            if (b.openBuyLamports >= MIN_QUALIFYING_BUY) {
              qualifiedMints.add(ev.mint);
            }
            b.entrySlot = -1;
            b.sleeve = 'none';
            b.pendingSleeve = 'none';
            b.openBuyLamports = 0n;
          }
        }
      }

      // Update portfolio equity & drawdown brake
      let equity = state.cash;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const b = books.get(mint);
        const feeBps = b !== undefined ? b.lastFeeBps : 125n;
        equity += estimateSellProceeds(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          feeBps,
        );
      }
      if (equity > peakEquity) peakEquity = equity;
      const portDd =
        peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
      const sizeMult =
        portDd >= cfg.ddStopBrake ? 0 : portDd >= cfg.ddHalfBrake ? 0.55 : 1.0;

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const pendingMints = new Set<Pubkey>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      // 1. Exits: hard stop-loss, 0-bps passive take-profit, graduation ride, graceful timeout
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const b = books.get(mint);
        if (b === undefined) continue;

        const held = b.entrySlot >= 0 ? slot - b.entrySlot : 0;
        const netVal = estimateSellProceeds(
          pos.token_amount,
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          b.lastFeeBps,
        );
        const cost = pos.cost_lamports > 0n ? pos.cost_lamports : 1n;
        const pnlPct = Number(netVal - cost) / Number(cost);
        const rqSol = Number(curve.real_quote_reserves) / 1e9;

        if (b.sleeve === 'pacer') {
          if (pnlPct >= 0.06) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 0 });
            pendingMints.add(mint);
          } else if (pnlPct <= -0.08 || held >= cfg.pacerMaxHoldSlots) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
            pendingMints.add(mint);
          }
          continue;
        }

        const isFlush = b.sleeve === 'whale_flush';
        const tp = isFlush ? cfg.flushTpPct : cfg.upTpPct;
        const sl = isFlush ? cfg.flushSlPct : cfg.upSlPct;
        const maxHold = isFlush ? cfg.flushMaxHoldSlots : cfg.upMaxHoldSlots;
        const holdGrad = rqSol >= cfg.holdToGradRqSol;

        if (pnlPct <= -sl) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
          pendingMints.add(mint);
          continue;
        }
        if (!holdGrad && pnlPct >= tp) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 0 });
          pendingMints.add(mint);
          continue;
        }
        if (!holdGrad && held >= maxHold) {
          const timeoutSlip =
            pnlPct > 0 && held < maxHold + cfg.passiveTimeoutGraceSlots ? 0 : 2500;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: timeoutSlip });
          pendingMints.add(mint);
          continue;
        }
      }

      // 2. Entries: one-shot per mint on Markov state cells (rq, net30, net300) + non-blocking 6h pacer
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let freeCash = state.freeCashLamports();
      if (openSlots <= 0 || freeCash < MIN_ORDER_LAMPORTS + txFee * 2n) return orders;

      const elapsed = elapsedSeconds(slot);
      const pacerNeeded =
        cfg.usePacer &&
        elapsed >= cfg.pacerStartSec &&
        qualifiedMints.size < cfg.pacerTargetCoins &&
        openSlots >= 2;

      for (const mint of touched) {
        if (openSlots <= 0 || orders.length >= maxOrders) break;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const b = books.get(mint);
        if (b === undefined || b.trades.length < 4) continue;

        const last = b.trades[b.trades.length - 1]!;
        const rq = last.rqSol;

        let net30 = 0;
        let net300 = 0;
        for (let i = b.trades.length - 1; i >= 0; i--) {
          const x = b.trades[i]!;
          const dt = slot - x.slot;
          if (dt <= 30) net30 += x.isBuy ? x.qSol : -x.qSol;
          if (dt <= 300) net300 += x.isBuy ? x.qSol : -x.qSol;
          if (dt > 300) break;
        }

        let chosen: SleeveKind = 'none';
        let targetLamports = 0n;
        let buySlip = 300;

        if (sizeMult > 0 && b.entriesTaken < 1) {
          if (
            cfg.useUptrendPause &&
            rq >= cfg.upRqLo &&
            rq <= cfg.upRqHi &&
            net300 >= cfg.upNet300Min &&
            net30 >= cfg.upNet30Lo &&
            net30 <= cfg.upNet30Hi &&
            (!cfg.upRequireBuyTick || last.isBuy)
          ) {
            chosen = 'uptrend_pause';
            targetLamports = solToLamports(cfg.upSizeSol * sizeMult);
            buySlip = cfg.upBuySlipBps;
          } else if (
            cfg.useWhaleFlush &&
            rq >= cfg.flushRqLo &&
            rq <= cfg.flushRqHi &&
            net30 <= cfg.flushNet30Max &&
            net300 >= cfg.flushNet300Min
          ) {
            chosen = 'whale_flush';
            targetLamports = solToLamports(cfg.flushSizeSol * sizeMult);
            buySlip = cfg.flushBuySlipBps;
          }
        }

        if (
          chosen === 'none' &&
          pacerNeeded &&
          !qualifiedMints.has(mint) &&
          !b.pacerDone &&
          rq >= 2.0 &&
          rq <= 28.0 &&
          last.isBuy
        ) {
          chosen = 'pacer';
          targetLamports = cfg.pacerSizeLamports;
          buySlip = 300;
        }

        if (chosen === 'none') continue;
        const maxCap = (state.maxBuyLamports(mint) * 98n) / 100n;
        let spend = maxCap < targetLamports ? maxCap : targetLamports;
        const cashBound = freeCash - txFee * 2n;
        if (spend > cashBound) spend = cashBound;
        if (spend < MIN_ORDER_LAMPORTS) continue;

        b.pendingSleeve = chosen;
        orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: buySlip });
        pendingMints.add(mint);
        openSlots -= 1;
        freeCash -= spend + txFee;
      }

      return orders;
    },
  };
}
