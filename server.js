require('dotenv').config();
const express = require('express');
const http = require('http');
const WebSocket = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });
const PORT = Number(process.env.PORT || 3000);
const API_KEY = (process.env.FINNHUB_API_KEY || '').trim();
const DEFAULT_SYMBOL = (process.env.STOCK_SYMBOL || 'ANT').trim().toUpperCase();
const POLL_SECONDS = Math.max(3, Math.min(5, Number(process.env.QUOTE_REFRESH_SECONDS || 5)));
const FX_RATE = 149.21;
const validSymbol = /^[A-Z0-9.-]{1,15}$/;
const requests = new Map();
const clients = new Set();
let providerSocket = null;
let streamConnected = false;
let reconnectTimer = null;
let firstTrade = null;
let lastPrice = null;
let lastCheck = null;
let lastTradeAt = null;
let providerError = null;
const fxCache = new Map();
let currenciesCache = { data: null, fetchedAt: 0 };


app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});
app.use(express.static(__dirname, { extensions: ['html'], etag: true, maxAge: 0, setHeaders(res, filePath) { if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache, must-revalidate'); } }));

function symbolOf(input) {
  const symbol = String(input || DEFAULT_SYMBOL).trim().toUpperCase();
  if (!validSymbol.test(symbol)) throw Error('Invalid stock symbol.');
  return symbol;
}
function broadcast(message) {
  const raw = JSON.stringify(message);
  for (const client of clients) if (client.readyState === WebSocket.OPEN) client.send(raw);
}
const quoteCache = new Map();
const quoteInFlight = new Map();
const QUOTE_CACHE_MS = Math.max(1000, Math.min(5000, Number(process.env.QUOTE_CACHE_MS || 3000)));
async function getQuote(symbol = DEFAULT_SYMBOL) {
  if (!API_KEY) throw Error('FINNHUB_API_KEY is not configured in the server .env file.');
  const now = Date.now(), cached = quoteCache.get(symbol);
  if (cached && now - cached.fetchedAt < QUOTE_CACHE_MS) return cached.data;
  if (quoteInFlight.has(symbol)) return quoteInFlight.get(symbol);
  const request = (async () => {
    try {
      const url = new URL('https://finnhub.io/api/v1/quote');
      url.searchParams.set('symbol', symbol);
      url.searchParams.set('token', API_KEY);
      const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      const data = await response.json();
      if (!response.ok) throw Error('Finnhub quote request failed with HTTP ' + response.status + '. Check API access and rate limits.');
      if (!data || !Number.isFinite(Number(data.c)) || Number(data.c) <= 0) throw Error('Finnhub has no valid quote for ' + symbol + '. Check symbol coverage and market-data permissions.');
      quoteCache.set(symbol, { data, fetchedAt: Date.now() });
      return data;
    } catch (error) {
      if (cached && Date.now() - cached.fetchedAt < 30000) {
        console.warn('Serving recent cached quote for ' + symbol + ': ' + error.message);
        return { ...cached.data, _stale: true, _staleAgeMs: Date.now() - cached.fetchedAt };
      }
      throw error;
    } finally {
      quoteInFlight.delete(symbol);
    }
  })();
  quoteInFlight.set(symbol, request);
  return request;
}


const extendedTrades = new Map();
function usSession(at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const values = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const weekday = !['Sat', 'Sun'].includes(values.weekday);
  const minutes = Number(values.hour) * 60 + Number(values.minute);
  if (!weekday) return 'Closed';
  if (minutes >= 240 && minutes < 570) return 'Pre-market';
  if (minutes >= 570 && minutes < 960) return 'Regular session';
  if (minutes >= 960 && minutes < 1200) return 'After-hours';
  return 'Closed';
}
function recordExtendedTrade(symbol, trade) {
  const price = Number(trade.p), timestamp = Number(trade.t) || Date.now();
  if (!Number.isFinite(price) || price <= 0) return;
  const session = usSession(new Date(timestamp));
  if (session !== 'Pre-market' && session !== 'After-hours') return;
  const saved = extendedTrades.get(symbol) || {};
  saved[session === 'Pre-market' ? 'premarket' : 'afterhours'] = { price, timestamp: new Date(timestamp).toISOString() };
  extendedTrades.set(symbol, saved);
}

function markTrade(trade) {
  const price = Number(trade.p);
  const timestamp = Number(trade.t) || Date.now();
  if (!Number.isFinite(price) || price <= 0) return;
  lastPrice = price;
  lastTradeAt = new Date(timestamp).toISOString();
  providerError = null;
  recordExtendedTrade(DEFAULT_SYMBOL, trade);
  if (!firstTrade) {
    firstTrade = { price, timestamp: new Date(timestamp).toISOString(), provider: 'Finnhub trade WebSocket' };
    broadcast({ type: 'first_trade', price, timestamp: firstTrade.timestamp });
  }
}
function connectProvider() {
  if (!API_KEY || providerSocket) return;
  console.log('Connecting to Finnhub trade stream for ' + DEFAULT_SYMBOL);
  const ws = new WebSocket('wss://ws.finnhub.io?token=' + encodeURIComponent(API_KEY));
  providerSocket = ws;
  const timeout = setTimeout(() => { if (ws.readyState !== WebSocket.OPEN) ws.terminate(); }, 12000);
  ws.on('open', () => {
    clearTimeout(timeout);
    streamConnected = true;
    providerError = null;
    ws.send(JSON.stringify({ type: 'subscribe', symbol: DEFAULT_SYMBOL }));
    broadcast({ type: 'connection', connected: true });
    console.log('Finnhub trade stream connected');
  });
  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.type === 'trade' && Array.isArray(message.data)) {
      for (const trade of message.data) markTrade(trade);
      broadcast(message);
    } else if (message.type === 'error') {
      providerError = String(message.msg || message.message || 'Finnhub rejected or interrupted the trade subscription.').slice(0, 240);
      broadcast({ type: 'provider_error', message: providerError });
      console.warn('Finnhub provider message:', providerError);
    }
  });
  ws.on('error', error => console.error('Finnhub WebSocket error:', error.message));
  ws.on('close', () => {
    clearTimeout(timeout);
    streamConnected = false;
    providerSocket = null;
    broadcast({ type: 'connection', connected: false });
    if (!reconnectTimer) reconnectTimer = setTimeout(() => { reconnectTimer = null; connectProvider(); }, 5000);
  });
}
function rateLimit(req, res, next) {
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const entry = requests.get(key) || { start: now, count: 0 };
  if (now - entry.start > 60000) { entry.start = now; entry.count = 0; }
  if (++entry.count > 30) return res.status(429).json({ error: 'Too many requests. Reduce refresh frequency.' });
  requests.set(key, entry);
  next();
}
app.get('/api/health', (_req, res) => res.json({
  ok: true,
  service: 'anthropic-ipo-tracker',
  streamConnected,
  lastTradeAt,
  providerError,
  providerConfigured: Boolean(API_KEY),
  refreshSeconds: POLL_SECONDS,
  quoteCacheSeconds: Math.round(QUOTE_CACHE_MS / 1000),
  now: new Date().toISOString()
}));
app.get('/api/config', (_req, res) => res.json({
  symbol: DEFAULT_SYMBOL,
  pollSeconds: POLL_SECONDS,
  provider: 'Finnhub WebSocket + quote fallback',
  providerConfigured: Boolean(API_KEY),
  fxUsdNpr: FX_RATE
}));
app.get('/api/currencies', async (_req, res) => {
  try {
    if (!currenciesCache.data || Date.now() - currenciesCache.fetchedAt > 86400000) {
      const response = await fetch('https://api.frankfurter.dev/v2/currencies', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw Error('Currency provider returned HTTP ' + response.status);
      const data = await response.json();
      if (!Array.isArray(data)) throw Error('Invalid currency list');
      currenciesCache = { data: data.map(c => ({ code: c.iso_code, name: c.name })).filter(c => c.code && c.name).sort((a,b) => a.code.localeCompare(b.code)), fetchedAt: Date.now() };
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({ currencies: currenciesCache.data, source: 'Frankfurter' });
  } catch (error) {
    console.error('Currency list unavailable:', error.message);
    res.status(502).json({ error: 'Currency list unavailable.' });
  }
});
app.get('/api/fx', async (req, res) => {
  try {
    const base = String(req.query.base || 'USD').trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(base)) return res.status(400).json({ error: 'Invalid base currency.' });
    let cached = fxCache.get(base);
    if (!cached || Date.now() - cached.fetchedAt > 3600000) {
      const url = new URL('https://api.frankfurter.dev/v2/rates');
      url.searchParams.set('base', base);
      const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw Error('FX provider returned HTTP ' + response.status);
      const data = await response.json();
      if (!Array.isArray(data)) throw Error('Invalid FX rates response');
      const rates = Object.fromEntries(data.map(item => [item.quote, Number(item.rate)]));
      if (!Object.keys(rates).length) throw Error('No reference rates available for ' + base);
      cached = { base, date: data[0].date, rates, fetchedAt: Date.now() };
      fxCache.set(base, cached);
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({ base, date: cached.date, rates: cached.rates, usdEur: base === 'USD' ? cached.rates.EUR : undefined, source: 'Frankfurter reference rates', fetchedAt: new Date(cached.fetchedAt).toISOString() });
  } catch (error) {
    console.error('FX reference rates unavailable:', error.message);
    const cached = fxCache.get(String(req.query.base || 'USD').trim().toUpperCase());
    if (cached) return res.json({ base: cached.base, date: cached.date, rates: cached.rates, usdEur: cached.rates.EUR, source: 'Frankfurter cached reference rates', stale: true });
    res.status(502).json({ error: 'Reference exchange rates unavailable.' });
  }
});

app.get('/api/extended-hours', rateLimit, async (req, res) => {
  let symbol;
  try { symbol = symbolOf(req.query.symbol); } catch (error) { return res.status(400).json({ error: error.message }); }
  try {
    const saved = extendedTrades.get(symbol) || {};
    const cachedQuote = quoteCache.get(symbol)?.data;
    const previousClose = cachedQuote && Number(cachedQuote.pc) > 0 ? Number(cachedQuote.pc) : null;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      symbol,
      session: usSession(),
      feedAvailable: streamConnected,
      premarket: saved.premarket || null,
      afterhours: saved.afterhours || null,
      previousClose,
      note: 'Finnhub WebSocket trade prints are shown when supplied for this symbol. Extended-hours coverage depends on Finnhub symbol coverage, subscription and exchange feed. Values are last observed trades, not executable quotes; data is held in memory and resets when the server restarts.'
    });
  } catch (error) {
    res.status(502).json({ error: 'Extended-hours data unavailable.' });
  }
});

app.get('/api/status', (_req, res) => res.json({
  tradingLive: Boolean(firstTrade),
  firstTrade,
  streamConnected,
  lastTradeAt,
  providerError,
  lastCheck,
  monitorIntervalSeconds: POLL_SECONDS,
  lastPrice
}));
const candleCache = new Map();
app.get('/api/candles', rateLimit, async (req, res) => {
  if (!API_KEY) return res.status(503).json({ error: 'FINNHUB_API_KEY is missing in .env.' });
  let symbol;
  try { symbol = symbolOf(req.query.symbol); } catch (error) { return res.status(400).json({ error: error.message }); }
  const from = Number(req.query.from), to = Number(req.query.to);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from <= 0 || to <= from || to - from > 8 * 60 * 60) {
    return res.status(400).json({ error: 'Invalid intraday candle time range.' });
  }
  const sessionKey = symbol + ':' + from;
  const cached = candleCache.get(sessionKey);
  if (cached && Date.now() - cached.fetchedAt < 60000 && cached.to >= to - 60000) {
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ ...cached.data, cached: true });
  }
  try {
    const url = new URL('https://finnhub.io/api/v1/stock/candle');
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('resolution', '1');
    url.searchParams.set('from', String(from));
    url.searchParams.set('to', String(to));
    url.searchParams.set('token', API_KEY);
    const response = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    const data = await response.json();
    if (!response.ok) throw Error('Finnhub candle request failed with HTTP ' + response.status + '.');
    if (data.s !== 'ok' || !Array.isArray(data.t) || !Array.isArray(data.c)) {
      if (data.s === 'no_data') return res.json({ symbol, status: 'no_data', candles: [], source: 'Finnhub 1-minute candles' });
      throw Error('Finnhub did not return intraday candles. Check candle-data permissions for this symbol and plan.');
    }
    const candles = data.t.map((time, i) => ({ t: Number(time) * 1000, p: Number(data.c[i]), h: Number(data.h?.[i]), l: Number(data.l?.[i]), o: Number(data.o?.[i]), v: Number(data.v?.[i]) }))
      .filter(point => Number.isFinite(point.t) && Number.isFinite(point.p) && point.p > 0);
    const result = { symbol, status: 'ok', candles, source: 'Finnhub 1-minute candles' };
    candleCache.set(sessionKey, { data: result, fetchedAt: Date.now(), to });
    res.setHeader('Cache-Control', 'no-store');
    res.json(result);
  } catch (error) {
    console.error('Intraday candles unavailable:', error.message);
    res.status(502).json({ error: error.message });
  }
});

app.get('/api/quote', rateLimit, async (req, res) => {
  if (!API_KEY) return res.status(503).json({ error: 'FINNHUB_API_KEY is missing in .env.' });
  let symbol;
  try { symbol = symbolOf(req.query.symbol); } catch (error) { return res.status(400).json({ error: error.message }); }
  try {
    const quote = await getQuote(symbol);
    lastCheck = new Date().toISOString();
    if (!lastTradeAt && Number(quote.c) > 0) lastPrice = Number(quote.c);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({ quote, symbol, source: quote._stale ? 'Finnhub cached fallback' : 'Finnhub', stale: Boolean(quote._stale), checkedAt: lastCheck });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});
server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
  if (url.pathname !== '/ws') { socket.destroy(); return; }
  let symbol;
  try { symbol = symbolOf(url.searchParams.get('symbol')); } catch { socket.destroy(); return; }
  if (symbol !== DEFAULT_SYMBOL) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, client => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => clients.delete(client));
    client.send(JSON.stringify({ type: 'connection', connected: streamConnected, lastTradeAt, providerError, lastPrice }));
    if (firstTrade) client.send(JSON.stringify({ type: 'first_trade', price: firstTrade.price, timestamp: firstTrade.timestamp }));
  });
});
server.listen(PORT, () => {
  console.log('ANT tracker listening on port ' + PORT);
  console.log('Live updates: Finnhub WebSocket ticks; quote fallback every ' + POLL_SECONDS + ' seconds.');
  if (!API_KEY) console.warn('FINNHUB_API_KEY missing; market feed disabled.');
  connectProvider();
});
process.on('SIGTERM', () => { if (providerSocket) providerSocket.close(); server.close(() => process.exit(0)); });
process.on('SIGINT', () => { if (providerSocket) providerSocket.close(); server.close(() => process.exit(0)); });
