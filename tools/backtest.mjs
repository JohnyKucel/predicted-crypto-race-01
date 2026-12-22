// Local backtest of the bot's strategy core over recent Coinbase 15m candles.
// Usage: node tools/backtest.mjs [hours] [feeBp]
// Simulates the same target/rebalance/tranche/activity rules as node/bot.mjs on
// historical closes, starting flat with $100k, and reports fills, PnL, max
// drawdown, and the two 12h split returns with an MPPM(gamma=10) estimate.
// This is a sanity check on past data, not a promise about the live race.

import { computeTargets, endTaper } from '../node/bot.mjs';

const HOURS = Number(process.argv[2] ?? '72');
const FEE_BP = Number(process.argv[3] ?? '10');
const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const STEP_MS = 15 * 60000;

async function fetchCandles(symbol, startMs, endMs) {
  const rows = [];
  let cursor = startMs;
  while (cursor < endMs) {
    const chunkEnd = Math.min(endMs, cursor + 300 * STEP_MS);
    const url =
      `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=900` +
      `&start=${new Date(cursor).toISOString()}&end=${new Date(chunkEnd).toISOString()}`;
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`coinbase ${symbol} HTTP ${res.status}`);
    const data = await res.json();
    for (const r of data) rows.push({ t: r[0] * 1000, close: Number(r[4]) });
    cursor = chunkEnd;
  }
  const byTime = new Map(rows.map((r) => [r.t, r.close]));
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([t, close]) => ({ t, close }));
}

function simulate(series, startIdx, endIdx, feeBp) {
  const fee = feeBp / 10000;
  let cash = 100000;
  const qty = Object.fromEntries(SYMBOLS.map((s) => [s, 0]));
  const entry = {};
  const lastOrderAt = {};
  let lastAnyOrderAt = 0;
  let fills = 0;
  let peak = cash;
  let maxDd = 0;
  const equityAt = (i) => cash + SYMBOLS.reduce((a, s) => a + qty[s] * series[s][i].close, 0);
  const startEquity = equityAt(startIdx);
  const splitMidIdx = startIdx + Math.floor((endIdx - startIdx) / 2);
  let splitMidEquity = null;
  const raceStartMs = series[SYMBOLS[0]][startIdx].t;
  const raceEndMs = series[SYMBOLS[0]][endIdx].t;

  const trade = (symbol, side, notional, price, now) => {
    if (side === 'buy') {
      const spend = Math.min(notional, cash);
      if (spend < 10) return false;
      qty[symbol] += (spend * (1 - fee)) / price;
      cash -= spend;
    } else {
      const sellQty = Math.min(qty[symbol], notional / price);
      if (sellQty * price < 10) return false;
      cash += sellQty * price * (1 - fee);
      qty[symbol] -= sellQty;
    }
    fills += 1;
    lastOrderAt[symbol] = now;
    lastAnyOrderAt = now;
    return true;
  };

  for (let i = startIdx; i <= endIdx; i++) {
    const now = series[SYMBOLS[0]][i].t;
    if (i === splitMidIdx) splitMidEquity = equityAt(i);
    // Evaluate every 15m candle (live bot polls every 2m but signals are 15m-based).
    const closes = Object.fromEntries(
      SYMBOLS.map((s) => [s, series[s].slice(Math.max(0, i - 299), i + 1).map((r) => r.close)]),
    );
    const prices = Object.fromEntries(SYMBOLS.map((s) => [s, series[s][i].close]));
    const equity = equityAt(i);
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, 1 - equity / peak);

    const taper = endTaper(now, raceEndMs);
    const { targets, info } = computeTargets(closes, { taper });

    for (const symbol of SYMBOLS) {
      const price = prices[symbol];
      const value = qty[symbol] * price;
      const e = entry[symbol];
      if (qty[symbol] > 0 && e?.avgPrice > 0) {
        e.peakPrice = Math.max(e.peakPrice ?? price, price);
        if (price < e.avgPrice * 0.97) {
          if (trade(symbol, 'sell', value, price, now)) delete entry[symbol];
          continue;
        }
        if (e.peakPrice > e.avgPrice * 1.02 && price < e.peakPrice * 0.985) {
          trade(symbol, 'sell', value * 0.5, price, now);
          e.peakPrice = price;
          continue;
        }
      }
      if (qty[symbol] <= 0) delete entry[symbol];
      const targetUsd = targets[symbol] * equity;
      const delta = targetUsd - value;
      const band = Math.max(equity * 0.03, Math.abs(targetUsd) * 0.3);
      if (Math.abs(delta) < band) continue;
      const cooldown = delta < 0 ? 15 * 60000 : 45 * 60000;
      if (now - (lastOrderAt[symbol] ?? 0) < cooldown) continue;
      if (delta > 0) {
        if ((raceEndMs - now) / 60000 < 20) continue;
        const notional = Math.min(delta, equity * 0.075);
        if (trade(symbol, 'buy', notional, price, now)) {
          const prevQty = Math.max(0, qty[symbol] - notional / price);
          entry[symbol] = {
            avgPrice: e?.avgPrice
              ? (e.avgPrice * prevQty + price * (notional / price)) / (prevQty + notional / price)
              : price,
            peakPrice: Math.max(e?.peakPrice ?? price, price),
          };
        }
      } else {
        const notional = Math.min(-delta, equity * 0.08, value);
        if (notional > equity * 0.005) trade(symbol, 'sell', notional, price, now);
      }
    }

    const elapsedFrac = Math.min(1, Math.max(0, (now - raceStartMs) / (raceEndMs - raceStartMs)));
    const behind = fills < 12 * elapsedFrac - 1;
    const urgent = (raceEndMs - now) / 60000 < 180 && fills < 10;
    if ((behind && now - lastAnyOrderAt > 45 * 60000) || (urgent && now - lastAnyOrderAt > 20 * 60000)) {
      const ranked = [...SYMBOLS].sort((a, b) => info[b].strength - info[a].strength);
      const strongest = ranked[0];
      const weakestHeld = SYMBOLS.filter((s) => qty[s] * prices[s] > equity * 0.02)
        .sort((a, b) => info[a].strength - info[b].strength)[0];
      const step = equity * 0.012;
      if (qty[strongest] * prices[strongest] < 0.15 * equity && info[strongest].strength > -0.3) {
        if (trade(strongest, 'buy', step, prices[strongest], now) && !entry[strongest]) {
          entry[strongest] = { avgPrice: prices[strongest], peakPrice: prices[strongest] };
        }
      } else if (weakestHeld) {
        trade(weakestHeld, 'sell', step, prices[weakestHeld], now);
      } else if (trade(strongest, 'buy', step, prices[strongest], now) && !entry[strongest]) {
        entry[strongest] = { avgPrice: prices[strongest], peakPrice: prices[strongest] };
      }
    }
  }

  const endEquity = equityAt(endIdx);
  const r1 = splitMidEquity / startEquity - 1;
  const r2 = endEquity / splitMidEquity - 1;
  const gamma = 10;
  const mppm = (365 / (1 - gamma)) * Math.log(((1 + r1) ** (1 - gamma) + (1 + r2) ** (1 - gamma)) / 2);
  return {
    fills,
    pnl: endEquity - startEquity,
    returnPct: (endEquity / startEquity - 1) * 100,
    maxDdPct: maxDd * 100,
    r1Pct: r1 * 100,
    r2Pct: r2 * 100,
    mppm,
    exposureEnd: SYMBOLS.reduce((a, s) => a + qty[s] * series[s][endIdx].close, 0) / endEquity,
  };
}

async function main() {
  const endMs = Date.now();
  const warmupMs = 95 * 3600000; // candle history so signals are warm at start
  const startMs = endMs - HOURS * 3600000 - warmupMs;
  const series = {};
  for (const symbol of SYMBOLS) {
    series[symbol] = await fetchCandles(symbol, startMs, endMs);
    console.log(`${symbol}: ${series[symbol].length} candles, last close ${series[symbol].at(-1).close}`);
  }
  const n = Math.min(...SYMBOLS.map((s) => series[s].length));
  for (const s of SYMBOLS) series[s] = series[s].slice(-n);

  // Main window: last HOURS. Plus rolling 24h windows every 12h for context.
  const windows = [];
  const mainStart = n - 1 - Math.floor((HOURS * 3600000) / STEP_MS);
  windows.push({ label: `last ${HOURS}h`, start: mainStart, end: n - 1 });
  for (let back = 0; back + 96 < n - 300; back += 48) {
    const end = n - 1 - back;
    windows.push({
      label: `24h ending ${new Date(series[SYMBOLS[0]][end].t).toISOString()}`,
      start: end - 96,
      end,
    });
    if (windows.length > 7) break;
  }
  for (const feeBp of [...new Set([0, FEE_BP, 25])]) {
    console.log(`\n--- assumed fee+slippage ${feeBp}bp per fill ---`);
    for (const w of windows) {
      if (w.start < 300) continue;
      const r = simulate(series, w.start, w.end, feeBp);
      console.log(
        `${w.label}: fills=${r.fills} pnl=$${r.pnl.toFixed(2)} ret=${r.returnPct.toFixed(3)}% ` +
          `maxDD=${r.maxDdPct.toFixed(3)}% splits=${r.r1Pct.toFixed(3)}%/${r.r2Pct.toFixed(3)}% ` +
          `MPPM10~${r.mppm.toFixed(3)} endExposure=${(r.exposureEnd * 100).toFixed(1)}%`,
      );
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
