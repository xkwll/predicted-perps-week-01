// Ember Perps Steady — live crypto perpetuals bot for predicted-perps-week-01.
// Paper trading on predicted.gg only. Every race order is a USD perpetual
// (<BASE>-PERP.HYPERLIQUID, asset_class "crypto") tagged mf1.<commit8>.<n>.
//
// Why this shape: the house ranks by MPPM(gamma=10) over UTC calendar-day
// splits, which punishes variance hard. Four flat days are already behind
// this entry, so the bot must earn steadily on the remaining days without
// a swingy day: small gross exposure, trend-following long AND short (perps
// allow both), a per-UTC-day profit lock and drawdown stop, a trailing
// give-back lock, per-position stops, and a hard flatten before the
// deadline. A liquidation scores the floor, so leverage stays far below
// the venue cap and no single order exceeds 20% of equity (venue cap 25%).
//
// Prices: OKX public swap tickers + 15m candles (predicted.gg serves no
// market prices; Hyperliquid's API was unreachable from the race machine,
// verified by timeout on 2026-12-30, while OKX answered in ~1s).
// Account/positions/orders: https://api.predicted.gg.
// Env: CT_API_KEY, RACE_COMMIT8 required; PREDICTED_API_URL, POLL_SEC,
// STATE_FILE, ONCE optional. Never commit the key.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC) || 60);
const STATE_FILE = process.env.STATE_FILE || resolve(process.cwd(), 'bot-state.json');
const DEADLINE = Date.parse('2027-01-02T23:48:00Z');
const FLATTEN_AT = DEADLINE - 18 * 60_000; // flat 18 min before the lock
const NO_NEW_AT = DEADLINE - 90 * 60_000; // no fresh risk in the last 90 min

const COINS = ['BTC', 'ETH', 'SOL'];
const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;
// Venue qty increments (GET /v1/instruments, verified 2026-12-30):
// BTC 0.00001, ETH 0.0001, SOL 0.01. A partial-reduce qty finer than the
// increment is refused 422 qty_increment, so floor to these decimals.
const QTY_DECIMALS = { BTC: 5, ETH: 4, SOL: 2 };
function floorQty(coin, qty) {
  const scale = 10 ** QTY_DECIMALS[coin];
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS[coin]);
}

// Risk budget, as fractions of equity.
const MAX_PER_COIN = 0.16; // one coin, either direction
const MAX_GROSS = 0.42; // all coins together
const MAX_ORDER = 0.20; // one order (venue allows 0.25)
const REBALANCE_BAND = 0.018; // ignore deltas smaller than 1.8% of equity
const DAY_TARGET = 0.0038; // +0.38% in a UTC day: lock it, stop for the day
const DAY_STOP = -0.0026; // -0.26% in a UTC day: stop for the day
const GIVEBACK = 0.0016; // retrace 0.16% from the day peak after +0.2%: lock
const POS_STOP = -0.0013; // one position losing 0.13% of equity: cut it

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, init = {}, timeoutMs = 25_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const api = (path, init = {}) =>
  fetchJson(`${API}${path}`, { ...init, headers: { authorization: `Bearer ${KEY}` } });

async function okx(path) {
  const doc = await fetchJson(`https://www.okx.com${path}`);
  if (doc.code !== '0' || !Array.isArray(doc.data)) throw new Error(`OKX ${path}: code ${doc.code}`);
  return doc.data;
}

// Last traded prices for BTC/ETH/SOL USDT swaps, keyed by coin.
async function fetchPrices() {
  const rows = await okx('/api/v5/market/tickers?instType=SWAP');
  const prices = {};
  for (const coin of COINS) {
    const row = rows.find((r) => r.instId === `${coin}-USDT-SWAP`);
    const px = Number(row?.last);
    if (Number.isFinite(px) && px > 0) prices[coin] = px;
  }
  return prices;
}

// 15m closes oldest-first for one coin (OKX returns newest-first rows
// [ts, open, high, low, close, ...]).
async function fetchCloses(coin) {
  const rows = await okx(`/api/v5/market/candles?instId=${coin}-USDT-SWAP&bar=15m&limit=100`);
  return rows.map((r) => Number(r[4])).filter((v) => v > 0).reverse();
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values) e = v * k + e * (1 - k);
  return e;
}

// Trend score in [-1, 1]: EMA spread on 15m closes plus 4h momentum.
// Zero inside a dead band so chop does not churn fees.
function trendScore(closes) {
  if (closes.length < 40) return 0;
  const last = closes[closes.length - 1];
  const spread = (ema(closes.slice(-60), 9) - ema(closes.slice(-60), 26)) / last;
  const momentum = last / closes[closes.length - 17] - 1; // ~4 hours of 15m bars
  const raw = spread * 260 + momentum * 55;
  if (Math.abs(raw) < 0.22) return 0;
  return Math.max(-1, Math.min(1, raw));
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), day: '', dayStartEquity: 0, dayPeak: 0, haltedDay: '', cooldown: {} };
  }
}

function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'crypto', time_in_force: 'gtc', type: 'market', ...order }),
  });
  log('order', clientOrderId, order.side, order.symbol, order.notional ? `$${order.notional}` : `qty ${order.qty}`,
    'status', accepted.order?.status || 'accepted');
  saveState(state);
  return accepted;
}

// Move one coin toward a signed target notional (dollars). Buys/sells use
// notional for opening/increasing and exact qty for closing/reducing, so a
// flatten never leaves dust behind.
async function moveToward(state, coin, targetUsd, position, price, equity) {
  const symbol = symbolOf(coin);
  const currentUsd = position.qty * price;
  const delta = targetUsd - currentUsd;
  if (Math.abs(delta) < equity * REBALANCE_BAND && targetUsd !== 0) return;
  if (targetUsd === 0 && position.qty === 0) return;
  const capped = Math.max(-equity * MAX_ORDER, Math.min(equity * MAX_ORDER, delta));
  if (targetUsd === 0) {
    // Close exactly what is held: sell a long, buy back a short.
    await placeOrder(state, {
      symbol,
      side: position.qty > 0 ? 'sell' : 'buy',
      qty: String(Math.abs(position.qty)),
    });
    return;
  }
  if (Math.sign(capped) === Math.sign(position.qty) || position.qty === 0) {
    await placeOrder(state, { symbol, side: capped > 0 ? 'buy' : 'sell', notional: Math.abs(capped).toFixed(2) });
  } else {
    // Reducing or flipping: close first with exact qty, flip next cycle.
    const closeQty = Math.min(Math.abs(position.qty), Math.abs(capped) / price);
    const qtyText = floorQty(coin, closeQty);
    if (!(Number(qtyText) > 0)) return;
    await placeOrder(state, {
      symbol,
      side: position.qty > 0 ? 'sell' : 'buy',
      qty: qtyText,
    });
  }
}

async function cycle(state) {
  const now = Date.now();
  const [account, posList, mids] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    fetchPrices(),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map();
  for (const p of posList.items || []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty || 0),
      unrealized: Number(p.unrealized_pnl || 0),
    });
  }

  // UTC-day bookkeeping for the profit lock / drawdown stop.
  const day = new Date(now).toISOString().slice(0, 10);
  if (state.day !== day) {
    state.day = day;
    state.dayStartEquity = equity;
    state.dayPeak = equity;
    log('new UTC day', day, 'start equity', equity.toFixed(2));
  }
  state.dayPeak = Math.max(state.dayPeak, equity);
  const dayRet = equity / state.dayStartEquity - 1;
  const peakRet = state.dayPeak / state.dayStartEquity - 1;

  const flattening = now >= FLATTEN_AT;
  let halted = state.haltedDay === day;
  if (!halted && !flattening) {
    if (dayRet >= DAY_TARGET) { halted = true; log('day target hit', (dayRet * 100).toFixed(3) + '% — locking'); }
    else if (dayRet <= DAY_STOP) { halted = true; log('day stop hit', (dayRet * 100).toFixed(3) + '% — standing down'); }
    else if (peakRet >= 0.002 && peakRet - dayRet >= GIVEBACK) {
      halted = true; log('give-back lock', 'peak', (peakRet * 100).toFixed(3) + '% now', (dayRet * 100).toFixed(3) + '%');
    }
    if (halted) state.haltedDay = day;
  }

  // Desired signed exposure per coin.
  const targets = new Map();
  if (flattening || halted || now >= NO_NEW_AT) {
    for (const coin of COINS) targets.set(coin, 0);
  } else {
    let gross = 0;
    for (const coin of COINS) {
      let closes = [];
      try {
        closes = await fetchCloses(coin);
      } catch (err) {
        // One coin's candle fetch failing must not abort the whole cycle:
        // hold that coin's current position (target = current value is
        // approximated by leaving it out of targets below via score 0 and
        // the rebalance band), and let the other coins trade.
        log(coin, 'candle fetch failed, holding:', err.message);
      }
      let score = trendScore(closes);
      if ((state.cooldown[coin] || 0) > now) score = 0;
      if (closes.length < 40) {
        // No usable candles: hold whatever is open instead of flattening
        // on missing data. Target the current marked value.
        const held = positions.get(symbolOf(coin)) || { qty: 0 };
        targets.set(coin, held.qty * Number(mids[coin] || 0));
        gross += Math.abs(targets.get(coin));
        log(coin, 'no candles, holding target $', targets.get(coin).toFixed(0));
        continue;
      }
      const frac = Math.sign(score) * Math.min(MAX_PER_COIN, 0.05 + 0.11 * Math.abs(score));
      targets.set(coin, score === 0 ? 0 : frac * equity);
      gross += Math.abs(targets.get(coin));
      log(coin, 'price', mids[coin], 'score', score.toFixed(2), 'target $', targets.get(coin).toFixed(0));
    }
    if (gross > equity * MAX_GROSS) {
      const scale = (equity * MAX_GROSS) / gross;
      for (const coin of COINS) targets.set(coin, targets.get(coin) * scale);
    }
  }

  for (const coin of COINS) {
    const price = Number(mids[coin]);
    if (!Number.isFinite(price) || price <= 0) { log(coin, 'no price, skipped'); continue; }
    const position = positions.get(symbolOf(coin)) || { qty: 0, unrealized: 0 };
    let target = targets.get(coin) || 0;
    // Per-position stop overrides the trend target and cools the coin off.
    if (position.qty !== 0 && position.unrealized < equity * POS_STOP && !flattening) {
      log(coin, 'position stop, unrealized', position.unrealized.toFixed(2));
      target = 0;
      state.cooldown[coin] = now + 3 * 3600_000;
    }
    try {
      await moveToward(state, coin, target, position, price, equity);
    } catch (err) {
      log(coin, 'order refused:', err.message);
    }
  }

  log('equity', equity.toFixed(2), 'day', (dayRet * 100).toFixed(3) + '%',
    'positions', [...positions.entries()].filter(([, p]) => p.qty !== 0)
      .map(([s, p]) => `${s}:${p.qty}`).join(' ') || 'flat',
    flattening ? 'FLATTENING' : halted ? 'HALTED-DAY' : 'racing');
  saveState(state);
  return { equity, dayRet, flattening };
}

async function main() {
  const state = loadState();
  log('Ember Perps Steady starting, commit8', COMMIT8, 'poll', POLL_SEC + 's',
    'deadline', new Date(DEADLINE).toISOString());
  let failures = 0;
  for (;;) {
    try {
      const { flattening } = await cycle(state);
      failures = 0;
      if (process.env.ONCE === '1') return;
      if (flattening && Date.now() > DEADLINE) { log('deadline passed, done'); return; }
    } catch (err) {
      failures += 1;
      log('cycle error', failures, err.message);
      if (process.env.ONCE === '1') throw err;
    }
    // Back off on repeated failures, never die on a network error.
    await sleep(Math.min(POLL_SEC * 1000 * 2 ** Math.min(failures, 4), 15 * 60_000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
