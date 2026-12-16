// Selective momentum rotation for the Solana 1H bars sprint.
//
// Idea: over a 72-hour forward window the expensive mistakes are (a) sitting
// fully invested through a broad drawdown just to mirror buy-and-hold, and
// (b) churning between near-identical names and donating the fee + slippage
// + pool impact on every hop. So this bot is deliberately picky:
//
//   * Every symbol is scored by horizon-normalised log returns over
//     3/6/12/24h (recent horizons weighted most), penalised by its recent
//     hourly volatility, with a small bonus when the horizons agree.
//   * It rebalances roughly every 4 bars into only the top 3-4 names whose
//     score is clearly positive, sized by score under a 24% cap, and holds
//     the rest in cash. Total exposure scales with market breadth (how many
//     names are scoring positively), so a one-coin rally gets a small book
//     and a broad advance gets a nearly full one.
//   * Incumbents get a ranking bonus (hysteresis): a challenger must be
//     meaningfully better, not epsilon better, to force a rotation. Target
//     changes smaller than ~3.5% of equity are ignored entirely.
//   * Positions have their own exits between rebalances: a hard stop, a
//     trailing stop once a position has run, and a trend-break exit when
//     the short horizons roll over hard. A portfolio drawdown guard cuts
//     exposure first and goes to cash with a cooldown if it deepens.
//   * No new entries in the last few bars of the 72h window; the harness
//     flattens what remains, which is cheaper than selling into the close.
//
// Deterministic: no clock, no randomness, no network, no files. The
// bars-replay/v1 line protocol is spoken directly on stdin/stdout.

import { createInterface } from 'node:readline';

// ---- tunables -------------------------------------------------------------
const HORIZONS: Array<[number, number]> = [
  [3, 0.2],
  [6, 0.25],
  [12, 0.3],
  [24, 0.25],
];
const MAX_NAMES = 4;
const MAX_WEIGHT = 0.24; // harness cap is 25%; stay a hair under it
const ENTRY_SCORE = 0.0016; // minimum score for a fresh position
const KEEP_SCORE = 0.0002; // incumbents must still score (barely) positive
const INCUMBENT_BONUS = 0.0022; // hysteresis in the ranking
const VOL_PENALTY = 0.15;
const REBALANCE_EVERY = 6;
const MIN_TRADE_FRAC = 0.06; // ignore target drift below 6% of equity
const STOP_LOSS = -0.045;
const TRAIL_ARM = 0.03; // trailing stop arms after +3% on the position
const TRAIL_GIVEBACK = 0.025; // ...and exits on a 2.5% give-back from peak
const DD_CUT = 0.05; // portfolio drawdown: halve exposure
const DD_FLAT = 0.09; // portfolio drawdown: go to cash, cool down
const DD_COOLDOWN_BARS = 8;
const STOP_COOLDOWN_BARS = 6;
const WINDOW_BARS = 72;
const LAST_ENTRY_BAR = 66; // scored-bar index after which no new buys
const SLIPPAGE_BPS = 350;

// ---- wire shapes (only the fields this bot reads) --------------------------
interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}
interface Bar {
  symbol: string;
  c: string;
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Fill {
  symbol: string;
  side: string;
  status: string;
}
interface Account {
  cash_quote_units: string;
  equity_quote_units: string;
  positions: Position[];
}

// ---- state ----------------------------------------------------------------
const scales = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>(); // close history, oldest first
const peakValue = new Map<string, number>(); // best position value since entry
const cooldownUntil = new Map<string, number>(); // symbol -> scored bar
let quoteScale = 6;
let warmupBars = 0;
let cash = 0;
let equity = 0;
let held = new Map<string, { qty: bigint; cost: number }>();
let peakEquity = 0;
let flatUntilBar = -1;
let filledTrades = 0;
let buyNextBar = false; // sells were just sent; their cash lands next batch
let orderSeq = 0;

function priceOf(symbol: string): number {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1]! : 0;
}

function positionValue(symbol: string): number {
  const p = held.get(symbol);
  const meta = scales.get(symbol);
  if (!p || !meta) return 0;
  const qty = Number(p.qty) / 10 ** meta.qty_scale;
  return qty * priceOf(symbol);
}

function logReturn(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= bars) return null;
  const then = h[h.length - 1 - bars]!;
  const now = h[h.length - 1]!;
  if (then <= 0 || now <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(symbol: string): number {
  const h = closes.get(symbol);
  if (!h || h.length < 8) return 0.02;
  const rets: number[] = [];
  const start = Math.max(1, h.length - 24);
  for (let i = start; i < h.length; i++) {
    if (h[i - 1]! > 0 && h[i]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 4) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  return Math.sqrt(varSum / rets.length);
}

/** Momentum score: weighted, horizon-normalised returns minus a vol toll. */
function score(symbol: string): number | null {
  let total = 0;
  let weightUsed = 0;
  let agreeing = 0;
  let horizonsSeen = 0;
  for (const [bars, weight] of HORIZONS) {
    const r = logReturn(symbol, bars);
    if (r === null) continue;
    total += weight * (r / Math.sqrt(bars));
    weightUsed += weight;
    horizonsSeen++;
    if (r > 0) agreeing++;
  }
  if (weightUsed < 0.6) return null; // not enough history to judge
  total /= weightUsed;
  total -= VOL_PENALTY * hourlyVol(symbol);
  if (horizonsSeen >= 3) total += 0.0009 * (agreeing / horizonsSeen - 0.5);
  return total;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function buyOrder(symbol: string, notional: number): Order {
  return {
    side: 'buy',
    client_id: `b${++orderSeq}`,
    symbol,
    notional_quote_units: String(Math.max(0, Math.floor(notional))),
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

function sellOrder(symbol: string, qty: bigint): Order {
  return {
    side: 'sell',
    client_id: `s${++orderSeq}`,
    symbol,
    qty: qty.toString(),
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

/** Sell a fraction (0..1) of a held position; full exits sell every unit. */
function sellFraction(symbol: string, frac: number): Order | null {
  const p = held.get(symbol);
  if (!p || p.qty <= 0n) return null;
  const qty = frac >= 0.999 ? p.qty : (p.qty * BigInt(Math.round(frac * 10000))) / 10000n;
  if (qty <= 0n) return null;
  return sellOrder(symbol, qty);
}

function decide(scoredBar: number): Order[] {
  const orders: Order[] = [];
  if (equity <= 0) return orders;

  // Portfolio drawdown guard bookkeeping.
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  // Score the universe once per batch.
  const scored: Array<{ symbol: string; s: number }> = [];
  for (const symbol of scales.keys()) {
    const s = score(symbol);
    if (s !== null) scored.push({ symbol, s });
  }
  const scoreOf = new Map(scored.map((x) => [x.symbol, x.s]));

  // -- per-position exits, checked every bar -------------------------------
  const exiting = new Set<string>();
  for (const symbol of held.keys()) {
    const p = held.get(symbol)!;
    const value = positionValue(symbol);
    if (value <= 0 || p.cost <= 0) continue;
    const peak = Math.max(peakValue.get(symbol) ?? value, value);
    peakValue.set(symbol, peak);
    const pnlFrac = value / p.cost - 1;
    const giveback = peak > 0 ? 1 - value / peak : 0;
    const s = scoreOf.get(symbol) ?? 0;
    const r3 = logReturn(symbol, 3) ?? 0;
    let reason = '';
    if (pnlFrac <= STOP_LOSS) reason = 'stop';
    else if (pnlFrac >= TRAIL_ARM && giveback >= TRAIL_GIVEBACK) reason = 'trail';
    else if (s < -0.004 && r3 < -0.015) reason = 'trend';
    if (reason) {
      const o = sellFraction(symbol, 1);
      if (o) {
        orders.push(o);
        exiting.add(symbol);
        peakValue.delete(symbol);
        if (reason !== 'trail') cooldownUntil.set(symbol, scoredBar + STOP_COOLDOWN_BARS);
      }
    }
  }

  // -- hard drawdown: everything to cash, then sit out a while -------------
  if (drawdown >= DD_FLAT && held.size > exiting.size) {
    for (const symbol of held.keys()) {
      if (exiting.has(symbol)) continue;
      const o = sellFraction(symbol, 1);
      if (o) {
        orders.push(o);
        exiting.add(symbol);
        peakValue.delete(symbol);
      }
    }
    flatUntilBar = scoredBar + DD_COOLDOWN_BARS;
    buyNextBar = false;
    return orders;
  }

  const isRebalance =
    scoredBar % REBALANCE_EVERY === 0 || buyNextBar || (scoredBar >= 44 && filledTrades < 8);
  buyNextBar = false;
  if (!isRebalance) return orders;
  if (scoredBar < flatUntilBar) return orders;
  if (scoredBar > LAST_ENTRY_BAR && exiting.size === 0) {
    // Late window: no fresh risk. Still allow the exits above to stand.
    return orders;
  }

  // -- rank with hysteresis --------------------------------------------------
  const ranked = scored
    .map((x) => ({
      symbol: x.symbol,
      s: x.s,
      rank: x.s + (held.has(x.symbol) && !exiting.has(x.symbol) ? INCUMBENT_BONUS : 0),
    }))
    .sort((a, b) => b.rank - a.rank || (a.symbol < b.symbol ? -1 : 1));

  const positive = scored.filter((x) => x.s > ENTRY_SCORE).length;
  // Exposure by breadth: a broad tape earns a full book, a narrow one doesn't.
  let exposure = positive >= 5 ? 0.95 : positive === 4 ? 0.86 : positive === 3 ? 0.72 : positive === 2 ? 0.52 : positive === 1 ? 0.3 : 0;
  // Regime check: if the median name is trending down, even the "best" names
  // are usually just falling slower — cut exposure hard rather than rotate
  // into relative strength inside a falling market.
  const sortedScores = scored.map((x) => x.s).sort((a, b) => a - b);
  const medianScore = sortedScores.length
    ? sortedScores[Math.floor(sortedScores.length / 2)]!
    : 0;
  if (medianScore < 0) exposure *= 0.55;
  else if (medianScore < ENTRY_SCORE * 0.5) exposure *= 0.85;
  if (drawdown >= DD_CUT) exposure *= 0.5;
  // Trade-count pacing: if the book has been too quiet, loosen slightly so
  // the >=8-trade guardrail is met by real rotation, not end-of-window noise.
  const pacing = scoredBar >= 40 && filledTrades < 10;
  const entryBar = pacing ? ENTRY_SCORE * 0.4 : ENTRY_SCORE;

  const targets = new Map<string, number>(); // symbol -> target weight
  if (exposure > 0 && scoredBar <= LAST_ENTRY_BAR) {
    const picks: Array<{ symbol: string; s: number }> = [];
    for (const cand of ranked) {
      if (picks.length >= MAX_NAMES) break;
      if (exiting.has(cand.symbol)) continue;
      const incumbent = held.has(cand.symbol);
      if (incumbent ? cand.s < KEEP_SCORE : cand.s < entryBar) continue;
      // Fresh entries also need the half-day trend pointing up, not just a
      // short bounce inside a downtrend.
      if (!incumbent && (logReturn(cand.symbol, 12) ?? -1) <= 0) continue;
      if (!incumbent && scoredBar < (cooldownUntil.get(cand.symbol) ?? -1)) continue;
      picks.push(cand);
    }
    // Weight by score (floored so a kept incumbent is not starved), capped.
    const strengths = picks.map((p) => Math.max(p.s, 0.0012));
    const strengthSum = strengths.reduce((a, b) => a + b, 0);
    picks.forEach((p, i) => {
      const w = Math.min(MAX_WEIGHT, (exposure * strengths[i]!) / strengthSum);
      targets.set(p.symbol, w);
    });
  }

  // -- translate targets into orders -----------------------------------------
  // Sells first in the list, but note their proceeds cannot fund buys in the
  // same reply: buys are sized against cash on hand right now, and if a
  // rotation sell went out we rebalance again next bar to deploy the cash.
  // No trim/top-up churn: an incumbent that stays in the book is left alone
  // (its weight drifts with price, which is free), unless it has grown past
  // the weight cap. Only names dropped from the target book are sold, whole.
  let soldSomething = false;
  for (const symbol of held.keys()) {
    if (exiting.has(symbol)) continue;
    const value = positionValue(symbol);
    if (!targets.has(symbol)) {
      const o = sellFraction(symbol, 1);
      if (o) {
        orders.push(o);
        soldSomething = true;
        peakValue.delete(symbol);
      }
    } else if (value > MAX_WEIGHT * equity * 1.04) {
      const excess = value - MAX_WEIGHT * equity;
      const o = sellFraction(symbol, Math.min(1, excess / Math.max(value, 1)));
      if (o) {
        orders.push(o);
        soldSomething = true;
      }
    }
  }

  let cashLeft = cash;
  // Buys only from cash already settled; leave a small buffer for fees.
  // Fresh names only — topping up an incumbent pays fees for no new signal.
  for (const [symbol, weight] of targets) {
    if (exiting.has(symbol) || held.has(symbol)) continue;
    const deficit = weight * equity;
    const spend = Math.min(deficit, cashLeft * 0.995);
    if (spend <= MIN_TRADE_FRAC * equity * 0.6) continue;
    orders.push(buyOrder(symbol, spend));
    cashLeft -= spend;
  }

  if (soldSomething && orders.every((o) => o.side === 'sell')) buyNextBar = true;
  else if (soldSomething) buyNextBar = true; // top up next bar with settled cash
  return orders.slice(0, 16);
}

// ---- protocol loop ----------------------------------------------------------
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    const capital = msg.capital as { quote_scale: number; quote_units: string };
    quoteScale = capital.quote_scale;
    equity = cash = Number(BigInt(capital.quote_units)) / 10 ** quoteScale;
    peakEquity = equity;
    for (const s of msg.symbols as HelloSymbol[]) {
      scales.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    for (const bar of msg.bars as Bar[]) {
      const meta = scales.get(bar.symbol);
      if (!meta) continue;
      const h = closes.get(bar.symbol)!;
      h.push(Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      if (h.length > 96) h.splice(0, h.length - 96);
    }
    for (const fill of (msg.fills as Fill[]) ?? []) {
      if (fill.status === 'filled') filledTrades++;
    }
    const account = msg.account as Account;
    cash = Number(BigInt(account.cash_quote_units)) / 10 ** quoteScale;
    equity = Number(BigInt(account.equity_quote_units)) / 10 ** quoteScale;
    held = new Map(
      account.positions.map((p) => [
        p.symbol,
        { qty: BigInt(p.qty), cost: Number(BigInt(p.cost_quote_units)) / 10 ** quoteScale },
      ]),
    );
    // Forget peak tracking for names no longer held.
    for (const symbol of [...peakValue.keys()]) {
      if (!held.has(symbol)) peakValue.delete(symbol);
    }
    const scoredBar = seq - warmupBars;
    const orders = scoredBar < 0 ? [] : decide(scoredBar);
    // Buy notionals are in quote units, not whole USDC: scale them up here.
    for (const o of orders) {
      if (o.side === 'buy' && o.notional_quote_units !== undefined) {
        o.notional_quote_units = String(
          Math.floor(Number(o.notional_quote_units) * 10 ** quoteScale),
        );
      }
    }
    process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
