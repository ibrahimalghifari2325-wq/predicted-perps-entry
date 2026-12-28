// Semeru Trend — live crypto perps bot for predicted-perps-week-01 (Node 22+, stdlib only).
//
// Strategy (adapted from our BTC Ledger trend logic): slow confirmed trend only.
//  - Hourly closes seeded from predicted.gg's own asset price history, then one close
//    per hour from live prices polled every 5 minutes. No chasing 15-minute moves: the signal is
//    EMA(12h) vs EMA(48h) and must hold the same direction for 3 consecutive hourly
//    evaluations before the target position changes.
//  - Long or short with the trend, flat when the trend is weak. Per-symbol target
//    notional is capped at 10% of equity (one order may add at most 25% anyway),
//    total gross exposure capped at 25% of equity: gamma=10 MPPM punishes variance,
//    and one liquidation floors the score, so leverage stays far below the 5x cap.
//  - Trailing stop: exit a position if price retraces 2.5% from its best mark since
//    entry; hard stop at 3% adverse from entry. After a stop-out, that symbol cools
//    down for 12 hours before it may re-enter.
//  - Rebalance only when the gap to target is at least 2% of equity, to keep fees
//    and churn low while still trading enough to clear the 10-fill gate.
// State (hourly closes, peaks, cooldowns, order counter) persists to a JSON file so
// restarts resume instead of resetting. Every race order is tagged
// client_order_id "mf1.<commit8>.<n>".
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), PREDICTED_API_URL/CT_API_URL,
// TRADE_SYMBOLS, POLL_INTERVAL_SEC (default 300), STATE_FILE, ONCE=1 for one cycle.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ASSET_CLASS = 'crypto';
const TIF = 'gtc';
const FAST_H = 12;
const SLOW_H = 48;
const CONFIRM_TICKS = 3; // hourly evaluations in same direction before acting
const TREND_MIN = 0.0015; // |fast-slow|/slow below this = no trend, go flat
const MAX_SYMBOL_FRAC = 0.10;
const MAX_GROSS_FRAC = 0.25;
const REBALANCE_MIN_FRAC = 0.02;
const TRAIL_PCT = 0.025;
const HARD_STOP_PCT = 0.03;
const COOLDOWN_MS = 12 * 3600 * 1000;
const QTY_DECIMALS = 6;

const here = dirname(fileURLToPath(import.meta.url));
const stateFile = process.env.STATE_FILE?.trim() || resolve(here, '..', 'bot-state.json');

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(state, path, init = {}) {
  return fetchJson(`${state.baseUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${state.apiKey}` },
  });
}

function loadState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), symbols: {} };
  }
}

function saveState(state) {
  mkdirSync(dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(state.persist, null, 1));
  renameSync(tmp, stateFile);
}

function symState(state, symbol) {
  state.persist.symbols[symbol] ??= {
    closes: [], // hourly closes, oldest first
    lastHour: 0, // epoch hour of last recorded close
    dir: 0, // confirmed direction -1/0/1
    pendingDir: 0,
    pendingTicks: 0,
    entryPrice: 0,
    peak: 0, // best mark since entry (max for long, min for short)
    cooldownUntil: 0,
  };
  return state.persist.symbols[symbol];
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

/** Hourly price points from predicted.gg itself (same venue we trade on). */
async function fetchPricePoints(state, symbol) {
  const coin = symbol.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
  if (!coin) return [];
  const data = await api(state, `/v1/assets/crypto/${coin.toLowerCase()}/prices`);
  return (data.points ?? [])
    .map((p) => ({ at: Date.parse(p.at), price: Number(p.price) }))
    .filter((p) => Number.isFinite(p.at) && Number.isFinite(p.price) && p.price > 0)
    .sort((a, b) => a.at - b.at);
}

/** Seed hourly closes from predicted.gg price history. */
async function seedHistory(state, symbol, ss) {
  const points = await fetchPricePoints(state, symbol);
  // One close per UTC hour: the last point inside each hour bucket.
  const byHour = new Map();
  for (const p of points) byHour.set(Math.floor(p.at / 3600000), p.price);
  const hours = [...byHour.keys()].sort((a, b) => a - b);
  const closes = hours.map((h) => byHour.get(h));
  if (closes.length >= SLOW_H) {
    ss.closes = closes.slice(-(SLOW_H + 24));
    ss.lastHour = hours[hours.length - 1];
    console.log(`[${new Date().toISOString()}] ${symbol} seeded ${ss.closes.length} hourly closes`);
  }
}

async function fetchMids(state, symbols) {
  const out = new Map();
  await Promise.all(symbols.map(async (symbol) => {
    const points = await fetchPricePoints(state, symbol);
    const last = points[points.length - 1];
    if (last) out.set(symbol, last.price);
  }));
  return out;
}

/** Raw trend direction from hourly closes: 1 long, -1 short, 0 flat/unknown. */
function trendDir(ss) {
  if (ss.closes.length < SLOW_H) return 0;
  const fast = ema(ss.closes.slice(-FAST_H * 3), FAST_H);
  const slow = ema(ss.closes, SLOW_H);
  const diff = (fast - slow) / slow;
  if (diff > TREND_MIN) return 1;
  if (diff < -TREND_MIN) return -1;
  return 0;
}

function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(Math.abs(qty) * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function placeOrder(state, order) {
  state.persist.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.persist.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: ASSET_CLASS, time_in_force: TIF, type: 'market', ...order };
  const accepted = await api(state, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const status = accepted.order?.status ?? 'accepted';
  console.log(`[${new Date().toISOString()}] ${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : body.qty} id=${clientOrderId} status=${status}`);
  saveState(state);
  return accepted;
}

async function step(state) {
  const [account, posList, mids] = await Promise.all([
    api(state, '/v1/account'),
    api(state, '/v1/positions'),
    fetchMids(state, state.symbols),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), p]));
  const now = Date.now();
  const hour = Math.floor(now / 3600000);
  let grossTarget = 0;

  for (const symbol of state.symbols) {
    const price = mids.get(symbol);
    if (!price) { console.warn(`[${new Date().toISOString()}] ${symbol} no price, skipped`); continue; }
    const ss = symState(state, symbol);
    if (ss.closes.length < SLOW_H) {
      try { await seedHistory(state, symbol, ss); } catch (err) {
        console.error(`[${new Date().toISOString()}] ${symbol} seed failed: ${err.message}`);
      }
    }
    // Record one close per hour from the live mid.
    const newHour = hour > ss.lastHour;
    if (newHour && ss.closes.length) {
      ss.closes.push(price);
      if (ss.closes.length > SLOW_H + 48) ss.closes.splice(0, ss.closes.length - (SLOW_H + 48));
      ss.lastHour = hour;
      // Confirmation counting happens on hourly evaluations only.
      const raw = trendDir(ss);
      if (raw === ss.pendingDir) ss.pendingTicks += 1;
      else { ss.pendingDir = raw; ss.pendingTicks = 1; }
      if (ss.pendingTicks >= CONFIRM_TICKS && ss.dir !== raw) {
        console.log(`[${new Date().toISOString()}] ${symbol} confirmed trend ${ss.dir} -> ${raw}`);
        ss.dir = raw;
      }
    }

    const pos = positions.get(symbol);
    const qty = Number(pos?.qty ?? 0);
    const qtyText = String(pos?.qty ?? '0');
    const posValue = qty * price; // signed

    // Track entry/peak for trailing stop.
    if (qty !== 0) {
      if (!ss.entryPrice) { ss.entryPrice = Number(pos?.avg_cost ?? price) || price; ss.peak = price; }
      ss.peak = qty > 0 ? Math.max(ss.peak || price, price) : Math.min(ss.peak || price, price);
    } else {
      ss.entryPrice = 0; ss.peak = 0;
    }

    // Stops first: they override the trend target.
    let stopped = false;
    if (qty > 0 && ss.peak > 0) {
      stopped = price <= ss.peak * (1 - TRAIL_PCT) || price <= ss.entryPrice * (1 - HARD_STOP_PCT);
    } else if (qty < 0 && ss.peak > 0) {
      stopped = price >= ss.peak * (1 + TRAIL_PCT) || price >= ss.entryPrice * (1 + HARD_STOP_PCT);
    }
    if (stopped) {
      console.log(`[${new Date().toISOString()}] ${symbol} stop-out at ${price} (entry ${ss.entryPrice}, peak ${ss.peak})`);
      try {
        await placeOrder(state, { symbol, side: qty > 0 ? 'sell' : 'buy', qty: floorQty(qty) });
        ss.cooldownUntil = now + COOLDOWN_MS;
        ss.entryPrice = 0; ss.peak = 0;
      } catch (err) { console.error(`[${new Date().toISOString()}] ${symbol} stop order refused: ${err.message}`); }
      continue;
    }

    const inCooldown = now < ss.cooldownUntil;
    let target = inCooldown ? 0 : ss.dir * equity * MAX_SYMBOL_FRAC;
    // Gross cap across symbols, in listed order.
    if (Math.abs(target) > 0) {
      const room = Math.max(0, equity * MAX_GROSS_FRAC - grossTarget);
      target = Math.sign(target) * Math.min(Math.abs(target), room);
      grossTarget += Math.abs(target);
    }
    const delta = target - posValue;
    if (Math.abs(delta) < equity * REBALANCE_MIN_FRAC) continue;

    try {
      if (target === 0 && qty !== 0) {
        // Full close sends the exact held quantity.
        await placeOrder(state, { symbol, side: qty > 0 ? 'sell' : 'buy', qty: floorQty(qty) === '0.000000' ? qtyText.replace('-', '') : floorQty(qty) });
        ss.entryPrice = 0; ss.peak = 0;
      } else if (delta > 0) {
        await placeOrder(state, { symbol, side: 'buy', notional: delta.toFixed(2) });
        if (qty === 0) { ss.entryPrice = price; ss.peak = price; }
      } else {
        await placeOrder(state, { symbol, side: 'sell', notional: Math.abs(delta).toFixed(2) });
        if (qty === 0) { ss.entryPrice = price; ss.peak = price; }
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
    }
  }
  saveState(state);
  console.log(`[${new Date().toISOString()}] tick equity=${equity.toFixed(2)} dirs=${state.symbols.map((s) => `${s}:${symState(state, s).dir}`).join(' ')}`);
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 300);
  const state = { baseUrl, apiKey, commit8, symbols, persist: loadState() };
  console.log(`Semeru Trend bot starting: symbols=${symbols.join(',')} commit8=${commit8} poll=${pollSec}s state=${stateFile}`);
  while (true) {
    try { await step(state); } catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
