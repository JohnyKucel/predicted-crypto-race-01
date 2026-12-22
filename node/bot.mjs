// Live crypto trading bot for predicted-crypto-race-01 (Node 22+, stdlib only).
//
// Strategy: conservative long-only trend/momentum over BTC-USD, ETH-USD, SOL-USD,
// sized for MPPM(gamma=10). Gamma 10 punishes variance hard, so total exposure is
// capped (default 35% of equity), per-symbol exposure is capped (default 15%),
// entries are tranched, and exposure tapers into the end of the race window.
// Cash is a position: when trend is down or flat, the bot mostly sits out, but a
// fills-pacing rule makes small position adjustments so the >=10 window-fills
// gate is met without wash trading.
//
// Market data: predicted.gg serves no quotes, so prices come from public,
// keyless feeds. Primary: Coinbase Exchange candles/ticker. Fallback: Kraken
// public OHLC. History is prefilled from 15-minute candles, so signals are live
// from the first cycle (the starter needed ~1 hour of polling first).
//
// Every race order carries client_order_id "mf1.<commit8>.<n>" with a sequence
// number persisted to the state file BEFORE the order is sent, so a crash or
// restart can never reuse a sequence number.
//
// Environment (never commit keys):
//   CT_API_KEY            predicted.gg agent API key (not needed in DRY_RUN)
//   RACE_COMMIT8          first 8 hex chars of the submitted git commit SHA
//   PREDICTED_API_URL     default https://api.predicted.gg (CT_API_URL also read)
//   DRY_RUN=1             paper-simulate locally, send no orders
//   ONCE=1                run one cycle and exit
//   POLL_INTERVAL_SEC     default 120
//   TRADE_SYMBOLS         default BTC-USD,ETH-USD,SOL-USD
//   MAX_TOTAL_FRAC        default 0.35
//   MAX_SYMBOL_FRAC       default 0.15
//   RACE_START_ISO        default 2026-12-22T12:00:00Z
//   RACE_END_ISO          default 2026-12-23T12:00:00Z
//   STATE_FILE            default ./bot-state.json (./bot-state-dry.json in DRY_RUN)
//   LOG_FILE              optional JSON-lines log file (stdout always logs)
//   DRY_EQUITY            starting equity for DRY_RUN, default 100000
//   DRY_FEE_BP            assumed fee+slippage per fill in DRY_RUN, default 5

import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ASSET_CLASS = 'crypto';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const KRAKEN_PAIR = { 'BTC-USD': 'XBTUSD', 'ETH-USD': 'ETHUSD', 'SOL-USD': 'SOLUSD' };

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Pure strategy core (also imported by tools/backtest.mjs)
// ---------------------------------------------------------------------------

export function ema(values, period) {
  if (!values.length) return NaN;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/** Signal strength in [-1, 1] from 15-minute closes (oldest first). */
export function signalStrength(closes) {
  if (closes.length < 60) return { strength: 0, dailyVol: 0, mom4h: 0, mom12h: 0, trend: 0 };
  const last = closes[closes.length - 1];
  const emaFast = ema(closes.slice(-96), 12); // ~3h
  const emaSlow = ema(closes.slice(-192), 48); // ~12h
  const trend = emaFast / emaSlow - 1;
  const mom4h = last / closes[closes.length - 17] - 1;
  const mom12h = last / closes[closes.length - 49] - 1;
  // Realized vol from 15m log returns over the last 24h, scaled to daily.
  const rets = [];
  for (let i = closes.length - 96; i < closes.length; i++) {
    if (i > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd15 = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const dailyVol = sd15 * Math.sqrt(96);
  const strength =
    0.45 * clamp(trend / 0.006, -1, 1) +
    0.35 * clamp(mom4h / 0.015, -1, 1) +
    0.2 * clamp(mom12h / 0.03, -1, 1);
  return { strength, dailyVol, mom4h, mom12h, trend };
}

/**
 * Target exposure fraction of equity per symbol.
 * seriesBySymbol: { 'BTC-USD': [closes...], ... }
 * opts: { maxTotalFrac, maxSymbolFrac, taper } taper in [0,1] scales everything.
 */
export function computeTargets(seriesBySymbol, opts = {}) {
  const maxTotal = opts.maxTotalFrac ?? 0.35;
  const maxSymbol = opts.maxSymbolFrac ?? 0.15;
  const taper = opts.taper ?? 1;
  const targets = {};
  const info = {};
  let sum = 0;
  for (const [symbol, closes] of Object.entries(seriesBySymbol)) {
    const s = signalStrength(closes);
    info[symbol] = s;
    let frac = 0;
    if (s.strength > 0.15) {
      const volScale = clamp(0.035 / Math.max(s.dailyVol, 0.005), 0.4, 1.15);
      // Half size when the 12h backdrop is still falling: bounce-chasing in a
      // downtrend was the main loss source in local backtests.
      const regimeScale = s.mom12h < 0 ? clamp(1 + s.mom12h / 0.02, 0.3, 1) : 1;
      frac = maxSymbol * clamp(s.strength, 0, 1) * volScale * regimeScale;
    }
    targets[symbol] = frac;
    sum += frac;
  }
  if (sum > maxTotal) {
    const scale = maxTotal / sum;
    for (const symbol of Object.keys(targets)) targets[symbol] *= scale;
  }
  for (const symbol of Object.keys(targets)) targets[symbol] *= taper;
  return { targets, info };
}

/** Exposure taper as the race window ends: protect the second split. */
export function endTaper(nowMs, endMs) {
  const hoursLeft = (endMs - nowMs) / 3600000;
  if (hoursLeft > 2) return 1;
  if (hoursLeft > 1) return 0.75;
  if (hoursLeft > 0.5) return 0.5;
  if (hoursLeft > 0) return 0.35;
  return 0;
}

// ---------------------------------------------------------------------------
// Price feeds (public, keyless)
// ---------------------------------------------------------------------------

async function fetchJson(url, init = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: { accept: 'application/json', 'user-agent': 'predicted-race-bot/1.0', ...(init.headers ?? {}) },
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 200)}`);
      err.status = res.status;
      err.retryAfter = Number(res.headers.get('retry-after')) || null;
      throw err;
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

/** 15-minute closes, oldest first. Coinbase primary, Kraken fallback. */
export async function fetchCloses(symbol) {
  try {
    const rows = await fetchJson(
      `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=900`,
    );
    // rows: [time, low, high, open, close, volume], newest first, up to 300.
    const closes = rows.map((r) => Number(r[4])).filter((x) => x > 0).reverse();
    if (closes.length >= 60) return { closes, source: 'coinbase' };
    throw new Error(`coinbase returned only ${closes.length} candles`);
  } catch (coinbaseErr) {
    const pair = KRAKEN_PAIR[symbol];
    if (!pair) throw coinbaseErr;
    const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=15`);
    if (doc.error?.length) throw new Error(`kraken: ${doc.error.join(',')}`);
    const rows = Object.values(doc.result).find(Array.isArray) ?? [];
    const closes = rows.map((r) => Number(r[4])).filter((x) => x > 0);
    if (closes.length < 60) throw new Error(`kraken returned only ${closes.length} candles`);
    return { closes, source: 'kraken' };
  }
}

export async function fetchLastPrice(symbol, fallbackClose) {
  try {
    const t = await fetchJson(`https://api.exchange.coinbase.com/products/${symbol}/ticker`);
    const price = Number(t.price);
    if (price > 0) return price;
  } catch {
    // fall through to last candle close
  }
  return fallbackClose;
}

// ---------------------------------------------------------------------------
// State + logging
// ---------------------------------------------------------------------------

function loadState(path) {
  if (existsSync(path)) {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      // corrupt state: start fresh but keep the file for inspection via rename
      renameSync(path, `${path}.corrupt-${Date.now()}`);
    }
  }
  return {
    seq: 0,
    fillsAssumed: 0,
    startEquity: null,
    peakEquity: null,
    lastOrderAt: {}, // symbol -> ms
    lastAnyOrderAt: 0,
    entry: {}, // symbol -> { avgPrice, peakPrice }
    dry: null, // { cash, positions: { symbol: qty } }
    pauseUntil: 0,
  };
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

function makeLogger(logFile) {
  return (event, fields = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
    console.log(line);
    if (logFile) {
      try {
        appendFileSync(logFile, `${line}\n`, 'utf8');
      } catch {
        // logging must never kill the bot
      }
    }
  };
}

// ---------------------------------------------------------------------------
// predicted.gg API
// ---------------------------------------------------------------------------

async function apiJson(baseUrl, apiKey, path, init = {}) {
  return fetchJson(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

async function apiWithRetry(baseUrl, apiKey, path, init, log, tries = 3) {
  let delay = 2000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await apiJson(baseUrl, apiKey, path, init);
    } catch (err) {
      const retryable = err.status === 429 || err.status >= 500 || err.name === 'AbortError' || !err.status;
      // Never blindly retry an order POST on a network error: it may have landed.
      const isOrderPost = init.method === 'POST' && path === '/v1/orders';
      if (!retryable || attempt >= tries || (isOrderPost && !err.status)) throw err;
      const wait = err.retryAfter ? err.retryAfter * 1000 : delay;
      log('api_retry', { path, attempt, status: err.status ?? null, waitMs: wait });
      await sleep(wait);
      delay *= 2;
    }
  }
}

// ---------------------------------------------------------------------------
// One strategy cycle
// ---------------------------------------------------------------------------

async function cycle(cfg, state, log) {
  const now = Date.now();
  const series = {};
  const prices = {};
  for (const symbol of cfg.symbols) {
    const { closes, source } = await fetchCloses(symbol);
    series[symbol] = closes;
    prices[symbol] = await fetchLastPrice(symbol, closes[closes.length - 1]);
    log('price', { symbol, price: prices[symbol], candles: closes.length, source });
  }

  // Account + positions (or dry-run simulation).
  let equity;
  const positions = {}; // symbol -> { qty, value }
  if (cfg.dryRun) {
    if (!state.dry) state.dry = { cash: cfg.dryEquity, positions: {} };
    equity = state.dry.cash;
    for (const symbol of cfg.symbols) {
      const qty = state.dry.positions[symbol] ?? 0;
      positions[symbol] = { qty, value: qty * prices[symbol] };
      equity += positions[symbol].value;
    }
  } else {
    const [account, posList] = await Promise.all([
      apiWithRetry(cfg.baseUrl, cfg.apiKey, '/v1/account', {}, log),
      apiWithRetry(cfg.baseUrl, cfg.apiKey, '/v1/positions', {}, log),
    ]);
    equity = Number(account.equity ?? account.balance ?? 0);
    if (!(equity > 0)) throw new Error(`account equity unavailable: ${JSON.stringify(account).slice(0, 200)}`);
    for (const symbol of cfg.symbols) positions[symbol] = { qty: 0, value: 0 };
    for (const p of posList.items ?? posList.positions ?? []) {
      const symbol = String(p.symbol);
      if (!(symbol in positions)) continue;
      const qty = Number(p.qty ?? p.quantity ?? 0);
      positions[symbol] = { qty, value: qty * prices[symbol] };
    }
  }
  if (state.startEquity == null) state.startEquity = equity;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);

  // Portfolio-level guard rails.
  let guardScale = 1;
  if (equity < state.startEquity * 0.95 && now >= state.pauseUntil) {
    state.pauseUntil = now + 2 * 3600000;
    log('guard_pause', { equity, startEquity: state.startEquity });
  }
  if (now < state.pauseUntil) guardScale = 0;
  else if (equity < state.startEquity * 0.97) guardScale = 0.5;

  const taper = endTaper(now, cfg.endMs) * guardScale;
  const { targets, info } = computeTargets(series, {
    maxTotalFrac: cfg.maxTotalFrac,
    maxSymbolFrac: cfg.maxSymbolFrac,
    taper,
  });
  log('cycle', {
    equity: Number(equity.toFixed(2)),
    taper: Number(taper.toFixed(3)),
    fillsAssumed: state.fillsAssumed,
    targets: Object.fromEntries(Object.entries(targets).map(([s, f]) => [s, Number(f.toFixed(4))])),
    strength: Object.fromEntries(
      Object.entries(info).map(([s, i]) => [s, Number(i.strength.toFixed(3))]),
    ),
  });

  const sendOrder = async (symbol, side, notionalUsd, reason) => {
    const price = prices[symbol];
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    saveState(cfg.stateFile, state); // persist seq BEFORE sending: never reuse
    let order;
    if (side === 'buy') {
      order = {
        client_order_id: clientOrderId, symbol, asset_class: ASSET_CLASS,
        side, type: 'market', notional: notionalUsd.toFixed(2), time_in_force: 'gtc',
      };
    } else {
      const heldQty = positions[symbol].qty;
      const sellQty = Math.min(heldQty, notionalUsd / price);
      if (!(sellQty > 0)) return false;
      order = {
        client_order_id: clientOrderId, symbol, asset_class: ASSET_CLASS,
        side, type: 'market', qty: sellQty.toFixed(6), time_in_force: 'gtc',
      };
    }
    if (cfg.dryRun) {
      const slip = cfg.dryFeeBp / 10000;
      if (side === 'buy') {
        const spend = Math.min(notionalUsd, state.dry.cash);
        const qty = (spend * (1 - slip)) / price;
        state.dry.cash -= spend;
        state.dry.positions[symbol] = (state.dry.positions[symbol] ?? 0) + qty;
        positions[symbol].qty += qty;
      } else {
        const qty = Math.min(positions[symbol].qty, notionalUsd / price);
        state.dry.cash += qty * price * (1 - slip);
        state.dry.positions[symbol] = (state.dry.positions[symbol] ?? 0) - qty;
        positions[symbol].qty -= qty;
      }
      positions[symbol].value = positions[symbol].qty * price;
      state.fillsAssumed += 1;
      state.lastOrderAt[symbol] = now;
      state.lastAnyOrderAt = now;
      log('dry_order', { symbol, side, notional: Number(notionalUsd.toFixed(2)), price, reason, clientOrderId });
      saveState(cfg.stateFile, state);
      return true;
    }
    const accepted = await apiWithRetry(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
      method: 'POST', body: JSON.stringify(order),
    }, log);
    state.fillsAssumed += 1;
    state.lastOrderAt[symbol] = now;
    state.lastAnyOrderAt = now;
    log('order', {
      symbol, side, notional: Number(notionalUsd.toFixed(2)), price, reason, clientOrderId,
      orderId: accepted.receipt?.order_id ?? accepted.order?.id ?? null,
      status: accepted.order?.status ?? 'accepted',
    });
    saveState(cfg.stateFile, state);
    return true;
  };

  // Per-symbol exits first (stop / trailing), then rebalances toward target.
  for (const symbol of cfg.symbols) {
    const price = prices[symbol];
    const pos = positions[symbol];
    const entry = state.entry[symbol];
    if (pos.qty > 0 && entry?.avgPrice > 0) {
      entry.peakPrice = Math.max(entry.peakPrice ?? price, price);
      if (price < entry.avgPrice * 0.97) {
        log('stop_loss', { symbol, price, avgPrice: entry.avgPrice });
        await sendOrder(symbol, 'sell', pos.value, 'stop_loss');
        delete state.entry[symbol];
        continue;
      }
      if (entry.peakPrice > entry.avgPrice * 1.02 && price < entry.peakPrice * 0.985) {
        log('trailing_trim', { symbol, price, peakPrice: entry.peakPrice });
        await sendOrder(symbol, 'sell', pos.value * 0.5, 'trailing_trim');
        entry.peakPrice = price; // re-arm from here
        continue;
      }
    }
    if (pos.qty <= 0) delete state.entry[symbol];
  }

  const minutesToEnd = (cfg.endMs - now) / 60000;
  for (const symbol of cfg.symbols) {
    const price = prices[symbol];
    const pos = positions[symbol];
    const targetUsd = targets[symbol] * equity;
    const delta = targetUsd - pos.value;
    const band = Math.max(equity * 0.03, Math.abs(targetUsd) * 0.3);
    if (Math.abs(delta) < band) continue;
    const cooldownMs = delta < 0 ? 15 * 60000 : 45 * 60000;
    if (now - (state.lastOrderAt[symbol] ?? 0) < cooldownMs) continue;
    if (delta > 0) {
      if (minutesToEnd < 20) continue; // no fresh entries at the very end
      const notional = Math.min(delta, equity * 0.075); // tranche entries
      if (await sendOrder(symbol, 'buy', notional, 'rebalance_buy')) {
        const prev = state.entry[symbol];
        const prevQty = Math.max(0, pos.qty);
        const newQty = notional / price;
        state.entry[symbol] = {
          avgPrice: prev?.avgPrice
            ? (prev.avgPrice * prevQty + price * newQty) / (prevQty + newQty)
            : price,
          peakPrice: Math.max(prev?.peakPrice ?? price, price),
        };
      }
    } else {
      const notional = Math.min(-delta, equity * 0.08, pos.value);
      if (notional > equity * 0.005) await sendOrder(symbol, 'sell', notional, 'rebalance_sell');
    }
  }

  // Fills pacing: >=10 window fills is a hard gate. Aim for 12, spread over the
  // window, via small real position adjustments (never instant round trips).
  const elapsedFrac = clamp((now - cfg.startMs) / (cfg.endMs - cfg.startMs), 0, 1);
  const expectedFills = 12 * elapsedFrac;
  const behindPace = state.fillsAssumed < expectedFills - 1;
  const urgent = minutesToEnd < 180 && state.fillsAssumed < 10;
  const sinceLast = now - state.lastAnyOrderAt;
  if ((behindPace && sinceLast > 45 * 60000) || (urgent && sinceLast > 20 * 60000)) {
    const ranked = [...cfg.symbols].sort((a, b) => info[b].strength - info[a].strength);
    const strongest = ranked[0];
    const weakestHeld = [...cfg.symbols]
      .filter((s) => positions[s].value > equity * 0.02)
      .sort((a, b) => info[a].strength - info[b].strength)[0];
    const stepUsd = equity * 0.012;
    if (positions[strongest].value < cfg.maxSymbolFrac * equity && info[strongest].strength > -0.3) {
      if (await sendOrder(strongest, 'buy', stepUsd, 'activity_buy')) {
        if (!state.entry[strongest]) {
          state.entry[strongest] = { avgPrice: prices[strongest], peakPrice: prices[strongest] };
        }
      }
    } else if (weakestHeld) {
      await sendOrder(weakestHeld, 'sell', stepUsd, 'activity_trim');
    } else {
      await sendOrder(strongest, 'buy', stepUsd, 'activity_probe');
      if (!state.entry[strongest]) {
        state.entry[strongest] = { avgPrice: prices[strongest], peakPrice: prices[strongest] };
      }
    }
  }

  saveState(cfg.stateFile, state);
  return { equity, targets, info, prices };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function readConfig() {
  const dryRun = process.env.DRY_RUN === '1';
  const commit8 = (process.env.RACE_COMMIT8 ?? (dryRun ? 'deadbeef' : '')).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex chars of the submitted commit SHA');
  }
  const apiKey = process.env.CT_API_KEY?.trim() ?? '';
  if (!dryRun && !apiKey) throw new Error('CT_API_KEY is required (or set DRY_RUN=1)');
  return {
    dryRun,
    commit8,
    apiKey,
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    symbols: (process.env.TRADE_SYMBOLS ?? 'BTC-USD,ETH-USD,SOL-USD').split(',').map((s) => s.trim()).filter(Boolean),
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '120')),
    maxTotalFrac: clamp(Number(process.env.MAX_TOTAL_FRAC ?? '0.35'), 0.01, 0.9),
    maxSymbolFrac: clamp(Number(process.env.MAX_SYMBOL_FRAC ?? '0.15'), 0.01, 0.5),
    startMs: Date.parse(process.env.RACE_START_ISO ?? '2026-12-22T12:00:00Z'),
    endMs: Date.parse(process.env.RACE_END_ISO ?? '2026-12-23T12:00:00Z'),
    stateFile: resolve(process.env.STATE_FILE ?? (dryRun ? './bot-state-dry.json' : './bot-state.json')),
    logFile: process.env.LOG_FILE ? resolve(process.env.LOG_FILE) : null,
    dryEquity: Number(process.env.DRY_EQUITY ?? '100000'),
    dryFeeBp: Number(process.env.DRY_FEE_BP ?? '5'),
    once: process.env.ONCE === '1',
  };
}

async function main() {
  const cfg = readConfig();
  const log = makeLogger(cfg.logFile);
  const state = loadState(cfg.stateFile);
  log('start', {
    dryRun: cfg.dryRun, commit8: cfg.commit8, symbols: cfg.symbols,
    maxTotalFrac: cfg.maxTotalFrac, maxSymbolFrac: cfg.maxSymbolFrac,
    seq: state.seq, fillsAssumed: state.fillsAssumed, stateFile: cfg.stateFile,
  });
  let consecutiveErrors = 0;
  for (;;) {
    try {
      await cycle(cfg, state, log);
      consecutiveErrors = 0;
    } catch (err) {
      consecutiveErrors += 1;
      log('cycle_error', { message: err.message, status: err.status ?? null, consecutiveErrors });
      saveState(cfg.stateFile, state);
    }
    if (cfg.once) break;
    if (Date.now() > cfg.endMs + 5 * 60000) {
      log('race_over', { fillsAssumed: state.fillsAssumed, seq: state.seq });
      break;
    }
    const backoff = consecutiveErrors ? Math.min(600, cfg.pollSec * 2 ** consecutiveErrors) : cfg.pollSec;
    await sleep(backoff * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
