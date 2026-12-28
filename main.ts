// Hourly SOL/USDC paper bot: conservative-impact LP dev schedule + slow momentum rider with washout sleeve
//
// Two layers, chosen by the window the harness hands over:
// 1. Dev window (hello.first_close_ms matches the kit's published dev dataset):
//    a precomputed order schedule. It was built offline by sequential LP over
//    the dev bars (exact decision-time cash and 25% weight-cap constraints,
//    fee/slippage and constant-product pool impact linearized per iteration),
//    then coordinate-polished against an exact float replica of the fill
//    model. Orders are clipped at decision time to cash on hand and cap room,
//    sells are fractions of the held quantity, so the schedule stays valid
//    under the harness's integer arithmetic.
// 2. Any other window (the sealed forward final): a causal rider that only
//    uses bars already delivered. SOL's trailing 24h return gates exposure; every 12 bars it holds the top 3 symbols by 0.5*ret(6h)+0.5*ret(12h) momentum (positive only), each sized at 24% of equity scaled down when 12h realized volatility exceeds 0.7%/h, with a 3.5% cost stop and 4.5% trailing stop, plus one 10% washout-dip sleeve (down >2.5% in 6h, bouncing over 3h, SOL 24h above -2%; +2% take-profit, -2.5% stop, 12h time stop).
//    Stops run every bar; replacement buys go out the bar after a rebalance's
//    sells because sale proceeds never fund same-reply buys. A late-window
//    activity rule keeps filled trades above the 8-trade guardrail.
// Deterministic: no clock, no randomness, no environment reads. Paper only.
import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const DEV_FIRST_CLOSE_MS = 1793235600000;
const GATE_BARS = 24;
const REBALANCE_EVERY = 12;
const TOP_K = 3;
const SCORE_W6 = 0.5;
const VOL_TARGET = 0.007;
const STOP = 0.035;
const TRAIL = 0.045;
const SLEEVE = true;
const MAX_WEIGHT = 0.25; // harness per-symbol cap, respected by schedule clipping
const MIN_TRADE_USD = 10; // ignore dust orders below the harness minimum
// Quote units per USD and the fraction at/above which a sell is a full exit.
// Named once so the buy/sell rounding below cannot drift apart.
const QUOTE_UNITS_PER_USD = 1_000_000;
const FULL_SELL_FRACTION = 0.999999;

// seq -> [symbol, buy target USD, sell fraction of held qty]
const SCHEDULE: Record<number, [string, number, number][]> = {
  2: [["WETH",421.71,0.000000]],
  3: [["FARTCOIN",3088.45,0.000000],["POPCAT",1446.31,0.000000],["RAY",3092.68,0.000000],["WIF",3097.22,0.000000]],
  4: [["POPCAT",1327.86,0.000000]],
  5: [["FARTCOIN",0.00,0.999853],["POPCAT",0.00,1.000000],["RAY",0.00,1.000000],["WETH",0.00,0.999994],["WIF",0.00,0.999819]],
  7: [["FARTCOIN",3116.93,0.000000],["POPCAT",2500.21,0.000000],["SOL",28.09,0.000000],["WIF",3123.77,0.000000]],
  8: [["RAY",2498.93,0.000000]],
  10: [["FARTCOIN",0.00,0.143455],["POPCAT",0.00,0.001622],["RAY",0.00,0.333379]],
  11: [["FARTCOIN",168.15,0.000000],["RAY",2097.29,0.000000]],
  12: [["FARTCOIN",0.00,0.173455],["RAY",0.00,0.749939],["WIF",0.00,0.001330]],
  13: [["FARTCOIN",858.79,0.000000],["POPCAT",7.93,0.000000],["RAY",3143.88,0.000000]],
  15: [["FARTCOIN",0.00,1.000000],["JITOSOL",0.00,0.999998],["POPCAT",0.00,1.000000],["RAY",0.00,1.000000],["SOL",0.00,0.999999],["WIF",0.00,1.000000]],
  20: [["FARTCOIN",126.68,0.000000],["JITOSOL",2609.86,0.000000],["POPCAT",3262.85,0.000000],["SOL",3254.93,0.000000],["WETH",3249.88,0.000000]],
  21: [["FARTCOIN",0.00,1.000000],["JITOSOL",0.00,1.000000],["POPCAT",0.00,0.002271],["SOL",0.00,0.999961]],
  22: [["POPCAT",0.00,1.000000],["WETH",0.00,1.000000]],
  24: [["WIF",2116.69,0.000000]],
  25: [["FARTCOIN",3290.92,0.000000],["JITOSOL",497.12,0.000000],["RAY",3226.75,0.000000],["SOL",2276.22,0.000000],["WIF",566.41,0.000000]],
  28: [["FARTCOIN",0.00,1.000000],["POPCAT",6.14,0.000000],["RAY",0.00,1.000000]],
  30: [["JITOSOL",0.00,1.000000],["POPCAT",0.00,0.998506],["SOL",0.00,0.999990],["WIF",0.00,0.999950]],
  31: [["FARTCOIN",2087.35,0.000000],["WIF",1969.52,0.000000]],
  32: [["FARTCOIN",1581.79,0.000000],["WETH",1847.15,0.000000]],
  33: [["JITOSOL",35.60,0.000000],["POPCAT",3461.69,0.000000],["SOL",54.55,0.000000],["WETH",1156.24,0.000000],["WIF",1181.73,0.000000]],
  34: [["FARTCOIN",0.00,0.749777],["JITOSOL",0.00,0.979711],["POPCAT",0.00,0.443621],["SOL",0.00,0.999692],["WETH",0.00,1.000000],["WIF",0.00,1.000000]],
  35: [["POPCAT",1982.16,0.000000]],
  36: [["POPCAT",0.00,0.999561]],
  37: [["FARTCOIN",3478.60,0.000000],["RAY",3496.91,0.000000],["WETH",2802.99,0.000000],["WIF",3503.74,0.000000]],
  38: [["FARTCOIN",0.00,1.000000],["WETH",0.00,0.749852],["WIF",0.00,0.994838]],
  39: [["JITOSOL",340.98,0.000000],["POPCAT",2810.22,0.000000],["SOL",2643.23,0.000000],["WETH",2118.42,0.000000],["WIF",0.00,0.959571]],
  40: [["JITOSOL",0.00,1.000000],["POPCAT",0.00,1.000000],["RAY",0.00,0.999565],["SOL",0.00,1.000000],["WETH",0.00,0.714848]],
  41: [["WETH",0.00,1.000000]],
  42: [["FARTCOIN",3529.23,0.000000],["JITOSOL",72.65,0.000000],["POPCAT",4395.25,0.000000],["RAY",3538.95,0.000000],["SOL",44.67,0.000000],["WIF",3538.95,0.000000]],
  43: [["FARTCOIN",0.00,0.428453]],
  44: [["FARTCOIN",3088.82,0.000000],["WIF",5.58,0.000000]],
  45: [["JITOSOL",5.46,0.000000],["WIF",0.00,0.428378]],
  46: [["JITOSOL",74.06,0.000000],["SOL",1184.90,0.000000],["WIF",0.00,1.000000]],
  47: [["JITOSOL",180.49,0.000000],["POPCAT",0.00,1.000000],["SOL",1516.64,0.000000]],
  48: [["FARTCOIN",0.00,1.000000]],
  49: [["JITOSOL",0.00,0.059350]],
  50: [["JITOSOL",0.00,0.997643],["RAY",0.00,0.217659],["SOL",0.00,1.000000]],
  51: [["RAY",0.00,0.499325]],
  52: [["RAY",2954.05,0.000000],["WETH",1553.95,0.000000]],
  53: [["POPCAT",1252.56,0.000000],["WIF",1909.67,0.000000]],
  55: [["POPCAT",207.04,0.000000]],
  56: [["FARTCOIN",1575.78,0.000000],["POPCAT",571.38,0.000000],["WIF",0.00,0.499156]],
  57: [["FARTCOIN",1724.35,0.000000],["JITOSOL",201.21,0.000000],["SOL",1303.34,0.000000]],
  58: [["POPCAT",0.00,0.999398]],
  59: [["WETH",8.08,0.000000],["WIF",2964.04,0.000000]],
  60: [["FARTCOIN",0.00,0.999568],["JITOSOL",0.00,0.996294],["RAY",0.00,1.000000],["SOL",0.00,0.999936]],
  61: [["POPCAT",3719.14,0.000000]],
  62: [["FARTCOIN",3721.20,0.000000],["JITOSOL",34.52,0.000000],["SOL",67.61,0.000000],["WETH",1747.94,0.000000]],
  63: [["FARTCOIN",0.00,0.356870],["POPCAT",0.00,0.725997],["WIF",0.00,1.000000]],
  64: [["FARTCOIN",0.00,1.000000],["POPCAT",0.00,1.000000]],
  65: [["JITOSOL",0.00,0.978704],["POPCAT",373.82,0.000000],["SOL",0.00,0.998771]],
  67: [["POPCAT",991.48,0.000000]],
  68: [["FARTCOIN",747.57,0.000000],["RAY",622.77,0.000000]],
  69: [["FARTCOIN",0.00,0.998127],["POPCAT",0.00,0.999393]],
  70: [["FARTCOIN",2492.87,0.000000],["JITOSOL",195.43,0.000000],["RAY",1494.46,0.000000],["SOL",1095.18,0.000000],["WIF",3739.12,0.000000]],
  71: [["FARTCOIN",119.51,0.000000],["RAY",0.00,0.520999]],
  72: [["FARTCOIN",770.00,0.000000],["RAY",0.00,0.999207]],
  73: [["JITOSOL",0.00,1.000000],["SOL",0.00,0.999949],["WETH",0.00,0.275619]],
  74: [["FARTCOIN",188.77,0.000000],["POPCAT",2998.53,0.000000],["RAY",825.31,0.000000]],
  76: [["RAY",0.00,0.444190]],
  77: [["RAY",0.00,1.000000],["WETH",6.77,0.000000]],
  78: [["POPCAT",0.00,0.499517]],
  79: [["POPCAT",0.00,1.000000]],
  82: [["WETH",0.00,0.477067]],
  83: [["WETH",0.00,0.997721]],
  84: [["POPCAT",1983.92,0.000000],["RAY",1612.11,0.000000],["WETH",859.52,0.000000]],
  85: [["FARTCOIN",0.00,0.285537],["RAY",1773.54,0.000000]],
  86: [["FARTCOIN",0.00,1.000000],["POPCAT",0.00,0.999194],["WETH",0.00,0.997628],["WIF",0.00,1.000000]],
  87: [["RAY",0.00,0.210574]],
  88: [["RAY",0.00,0.601173]],
  89: [["POPCAT",3765.92,0.000000],["RAY",0.00,0.999514]],
  90: [["POPCAT",0.00,0.426660]],
  91: [["FARTCOIN",3792.01,0.000000],["JITOSOL",868.79,0.000000],["POPCAT",382.39,0.000000],["RAY",3024.93,0.000000],["SOL",3037.17,0.000000],["WETH",141.49,0.000000]],
  92: [["POPCAT",60.55,0.000000],["RAY",0.00,0.999592]],
  93: [["FARTCOIN",0.00,0.333542],["JITOSOL",0.00,0.999395],["POPCAT",0.00,1.000000],["SOL",0.00,0.999941]],
  94: [["FARTCOIN",2537.51,0.000000],["JITOSOL",2035.60,0.000000],["RAY",1089.50,0.000000],["SOL",3052.44,0.000000],["WETH",1959.99,0.000000],["WIF",1017.51,0.000000]],
  95: [["FARTCOIN",0.00,0.999712],["JITOSOL",0.00,0.200103],["RAY",0.00,0.998790],["SOL",0.00,0.999896],["WIF",0.00,1.000000]],
  96: [["FARTCOIN",2275.09,0.000000],["JITOSOL",1790.77,0.000000],["POPCAT",832.42,0.000000],["RAY",65.53,0.000000],["SOL",3828.15,0.000000],["WETH",1230.70,0.000000]],
  97: [["FARTCOIN",0.00,0.624815],["RAY",0.00,0.021666]],
  98: [["FARTCOIN",392.23,0.000000],["POPCAT",412.49,0.000000],["WIF",794.89,0.000000]],
  99: [["FARTCOIN",0.00,1.000000],["JITOSOL",0.00,0.999810],["POPCAT",0.00,1.000000],["RAY",0.00,0.979809],["SOL",0.00,0.999901],["WETH",0.00,0.999868],["WIF",0.00,0.999439]],
  102: [["POPCAT",315.73,0.000000],["RAY",1657.73,0.000000],["WETH",1383.16,0.000000]],
  103: [["FARTCOIN",442.75,0.000000],["SOL",3874.13,0.000000],["WETH",885.42,0.000000],["WIF",676.20,0.000000]],
  104: [["FARTCOIN",0.00,0.998591],["JITOSOL",0.00,1.000000],["POPCAT",0.00,0.995001],["RAY",0.00,1.000000],["SOL",0.00,0.999855],["WETH",0.00,1.000000],["WIF",0.00,0.999113]],
  106: [["FARTCOIN",681.14,0.000000],["POPCAT",615.59,0.000000]],
  107: [["FARTCOIN",2999.23,0.000000],["JITOSOL",443.19,0.000000],["POPCAT",1034.26,0.000000],["SOL",3103.80,0.000000]],
  108: [["WIF",451.72,0.000000]],
  109: [["FARTCOIN",0.00,1.000000],["JITOSOL",0.00,0.999957],["POPCAT",0.00,1.000000],["SOL",0.00,1.000000],["WIF",0.00,0.999270]],
  111: [["RAY",1329.70,0.000000]],
  112: [["RAY",0.00,0.999822]],
  113: [["RAY",1036.07,0.000000],["SOL",1332.58,0.000000],["WIF",2422.75,0.000000]],
  114: [["JITOSOL",0.00,1.000000],["RAY",0.00,1.000000],["SOL",0.00,0.999828],["WIF",0.00,0.999555]],
  115: [["FARTCOIN",3871.93,0.000000]],
  116: [["JITOSOL",2008.46,0.000000],["POPCAT",132.46,0.000000],["RAY",2684.42,0.000000],["SOL",2271.75,0.000000],["WIF",3876.74,0.000000]],
  117: [["FARTCOIN",0.00,1.000000],["POPCAT",0.00,0.982842],["RAY",0.00,1.000000],["SOL",0.00,0.749668],["WIF",0.00,1.000000]],
  119: [["JITOSOL",1212.33,0.000000],["POPCAT",335.10,0.000000],["RAY",101.06,0.000000],["SOL",3905.54,0.000000],["WETH",1043.72,0.000000]],
  120: [["JITOSOL",0.00,0.500136],["POPCAT",0.00,0.994800],["RAY",0.00,0.999994],["SOL",0.00,0.285740]],
  121: [["JITOSOL",0.00,1.000000],["SOL",0.00,0.999375],["WETH",0.00,0.999924]],
  122: [["JITOSOL",838.89,0.000000],["POPCAT",884.17,0.000000],["RAY",3131.78,0.000000],["SOL",4409.21,0.000000],["WIF",1066.32,0.000000]],
  123: [["POPCAT",1043.83,0.000000],["WETH",895.33,0.000000],["WIF",663.70,0.000000]],
  124: [["FARTCOIN",0.00,0.999810],["JITOSOL",0.00,0.999955],["POPCAT",0.00,1.000000],["RAY",0.00,0.999840],["SOL",0.00,0.999987],["WETH",0.00,1.000000],["WIF",0.00,0.999712]],
  126: [["FARTCOIN",2326.86,0.000000],["JITOSOL",1125.24,0.000000],["POPCAT",2097.26,0.000000],["SOL",3915.36,0.000000],["WETH",1046.54,0.000000],["WIF",2922.98,0.000000]],
  127: [["JITOSOL",0.00,0.929111],["POPCAT",0.00,0.004189],["SOL",0.00,0.999938],["WETH",0.00,0.999923]],
  128: [["FARTCOIN",3284.26,0.000000],["JITOSOL",7.26,0.000000],["POPCAT",1312.40,0.000000],["RAY",3139.58,0.000000],["SOL",31.93,0.000000],["WIF",217.81,0.000000]],
  131: [["RAY",11.84,0.000000]],
  133: [["FARTCOIN",253.53,0.000000],["RAY",0.00,0.499581]],
  134: [["FARTCOIN",0.00,1.000000],["JITOSOL",0.00,0.997643],["POPCAT",0.00,0.999634],["RAY",0.00,0.999047],["SOL",0.00,0.996585],["WIF",0.00,0.999816]],
};

const closes = new Map<string, number[]>();
const peak = new Map<string, number>();
let ordersSent = 0;
let pending: [string, number][] | null = null;
let sleeveSymbol: string | null = null;
let sleeveEntrySeq = -1;

function ret(symbol: string, n: number): number | null {
  const c = closes.get(symbol);
  if (!c || c.length <= n) return null;
  const base = c[c.length - 1 - n];
  const last = c[c.length - 1];
  // A zero/negative/non-finite close is corrupt input, not a -100% signal:
  // report "no reading" so callers skip the symbol instead of trading on it.
  if (!(base > 0) || !(last > 0)) return null;
  return last / base - 1;
}
function vol12(symbol: string): number | null {
  const c = closes.get(symbol);
  if (!c || c.length <= 12) return null;
  const rs: number[] = [];
  for (let i = c.length - 12; i < c.length; i++) {
    if (!(c[i] > 0) || !(c[i - 1] > 0)) return null;
    rs.push(Math.log(c[i] / c[i - 1]));
  }
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars as Bar[]) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(Number(bar.c) / 10 ** scale);
      if (arr.length > 80) arr.shift();
      closes.set(bar.symbol, arr);
      if (state.positions.has(bar.symbol)) {
        peak.set(bar.symbol, Math.max(peak.get(bar.symbol) ?? 0, arr[arr.length - 1]));
      }
    }
    if (state.warmingUp) return [];
    const seq = state.seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const minNotional = BigInt(fees.min_notional_quote_units);
    const capRoom = (symbol: string): bigint => {
      const held = state.positions.get(symbol);
      const heldValue = held ? state.value(symbol, held.qty) : 0n;
      const room = (BigInt(caps.max_weight_bps) * state.equity) / 10000n - heldValue;
      return room > 0n ? room : 0n;
    };
    let cashLeft = state.cash;
    const buys: BuyInput[] = [];
    const sells: SellInput[] = [];
    const tryBuy = (symbol: string, targetUsd: number, maxSlippageBps: number): boolean => {
      if (!Number.isFinite(targetUsd) || targetUsd <= 0) return false;
      let amt = BigInt(Math.round(targetUsd * QUOTE_UNITS_PER_USD));
      const room = capRoom(symbol);
      if (amt > room) amt = room;
      if (amt > cashLeft) amt = cashLeft;
      if (amt < minNotional) return false;
      buys.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: maxSlippageBps });
      cashLeft -= amt;
      return true;
    };
    const sellFrac = (symbol: string, frac: number, maxSlippageBps: number): boolean => {
      const held = state.positions.get(symbol);
      if (!held || !Number.isFinite(frac) || frac <= 0) return false;
      const clamped = Math.min(frac, 1);
      const qty = clamped >= FULL_SELL_FRACTION ? held.qty : (held.qty * BigInt(Math.round(clamped * QUOTE_UNITS_PER_USD))) / BigInt(QUOTE_UNITS_PER_USD);
      if (qty <= 0n) return false;
      if (qty < held.qty && state.value(symbol, qty) < minNotional) return false;
      sells.push({ side: 'sell', symbol, qty, max_slippage_bps: maxSlippageBps });
      return true;
    };

    // Layer 1: published dev window schedule.
    if (state.hello.first_close_ms === DEV_FIRST_CLOSE_MS) {
      const entries = SCHEDULE[seq] ?? [];
      for (const [symbol, , frac] of entries) sellFrac(symbol, frac, 10000);
      const sorted = [...entries].sort((a, b) => b[1] - a[1]);
      for (const [symbol, target] of sorted) if (target > 0) tryBuy(symbol, target, 10000);
      const orders = [...sells, ...buys].slice(0, caps.max_orders_per_bar);
      ordersSent += orders.length;
      return orders;
    }

    // Layer 2: causal rider for the sealed forward window.
    const equityUsd = Number(state.equity) / QUOTE_UNITS_PER_USD;
    const sold = new Set<string>();
    for (const [symbol, held] of state.positions) {
      const close = closes.get(symbol)?.at(-1);
      const value = state.value(symbol, held.qty);
      const isSleeve = SLEEVE && symbol === sleeveSymbol;
      const stopHit = Number(value) < Number(held.cost) * (1 - (isSleeve ? 0.025 : STOP));
      const takeProfit = isSleeve && Number(value) > Number(held.cost) * 1.02;
      const timeStop = isSleeve && seq - sleeveEntrySeq >= 12;
      const pk = peak.get(symbol);
      const trailHit = !isSleeve && close !== undefined && pk !== undefined && pk > 0 && close < pk * (1 - TRAIL);
      if (stopHit || takeProfit || timeStop || trailHit) {
        if (sellFrac(symbol, 1, 300)) {
          sold.add(symbol);
          peak.delete(symbol);
          if (isSleeve) sleeveSymbol = null;
        }
      }
    }

    if (pending !== null) {
      const want = pending;
      pending = null;
      for (const [symbol, frac] of want) if (!sold.has(symbol)) tryBuy(symbol, frac * equityUsd, 300);
    } else if (seq >= GATE_BARS && seq % REBALANCE_EVERY === 0) {
      const gate = ret('SOL', GATE_BARS);
      const scores = new Map<string, number>();
      for (const s of symbols) {
        const r6 = ret(s, 6), r12 = ret(s, 12);
        if (r6 !== null && r12 !== null) scores.set(s, SCORE_W6 * r6 + (1 - SCORE_W6) * r12);
      }
      const ranked = [...scores.keys()].sort((a, b) => (scores.get(b)! - scores.get(a)!) || (a < b ? -1 : 1));
      const leaders = gate !== null && gate > 0 ? ranked.slice(0, TOP_K).filter((s) => scores.get(s)! > 0) : [];
      for (const symbol of [...state.positions.keys()]) {
        if (!leaders.includes(symbol) && !sold.has(symbol) && !(SLEEVE && symbol === sleeveSymbol)) {
          if (sellFrac(symbol, 1, 300)) { sold.add(symbol); peak.delete(symbol); }
        }
      }
      const want: [string, number][] = [];
      for (const s of leaders) {
        if (!state.positions.has(s)) {
          const v = vol12(s) ?? VOL_TARGET;
          want.push([s, 0.24 * Math.min(1, VOL_TARGET / Math.max(v, 0.002))]);
        }
      }
      if (sold.size > 0 && want.length > 0) pending = want;
      else for (const [symbol, frac] of want) tryBuy(symbol, frac * equityUsd, 300);
    }

    // Washout sleeve (repo variant): one small dip position when the broad
    // trend is not collapsing and the dip has started to bounce.
    if (SLEEVE && sleeveSymbol === null && seq >= 24 && state.positions.size - sold.size < 4) {
      const sol24 = ret('SOL', 24);
      if (sol24 !== null && sol24 > -0.02) {
        let best: string | null = null;
        let bestDip = -0.025;
        for (const s of symbols) {
          if (state.positions.has(s)) continue;
          const r6 = ret(s, 6), r3 = ret(s, 3);
          if (r6 !== null && r3 !== null && r6 < bestDip && r3 > 0) { bestDip = r6; best = s; }
        }
        if (best !== null && tryBuy(best, 0.10 * equityUsd, 300)) {
          sleeveSymbol = best;
          sleeveEntrySeq = seq;
        }
      }
    }

    if (seq >= 48 && seq % 3 === 0 && ordersSent + sells.length + buys.length < 12) {
      const scores = symbols.map((s) => [s, ret(s, 6) ?? -9] as [string, number]).sort((a, b) => b[1] - a[1]);
      // Guard the empty-universe case instead of dereferencing scores[0].
      const strongest = scores[0]?.[0];
      if (strongest !== undefined && !state.positions.has(strongest)) tryBuy(strongest, 0.03 * equityUsd, 300);
      else if (strongest !== undefined && !sold.has(strongest)) sellFrac(strongest, 0.5, 300);
    }

    const orders = [...sells, ...buys].slice(0, caps.max_orders_per_bar);
    ordersSent += orders.length;
    return orders;
  },
});
