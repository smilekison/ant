# Anthropic ANT Portfolio Tracker

A compact Node.js ANT portfolio dashboard organised into Overview, Portfolio, Trade flow and Trading & data tabs. It uses a persistent Finnhub WebSocket for event-driven trade updates and quote snapshots only as a fallback.

## Requirements
- Node.js 20 or later.
- Finnhub API token with access to ANT quote data and the relevant real-time US equity trade stream.
- Hosting that keeps a Node.js process running and supports WebSocket upgrades. GitHub Pages alone cannot run the backend.

## Setup
```bash
npm install
cp .env.example .env
```
Edit `.env`:
```dotenv
FINNHUB_API_KEY=your_actual_finnhub_token
STOCK_SYMBOL=ANT
PORT=3000
QUOTE_REFRESH_SECONDS=5
QUOTE_CACHE_MS=3000
```
Start:
```bash
npm start
```
Open the website. It refreshes automatically; no manual refresh is needed.

## Environment variables
| Variable | Default | Purpose |
|---|---|---|
| `FINNHUB_API_KEY` | required | Private Finnhub token |
| `STOCK_SYMBOL` | `ANT` | Ticker symbol |
| `PORT` | `3000` | HTTP server port |
| `QUOTE_REFRESH_SECONDS` | `5` | Browser quote snapshot fallback interval, clamped to 3–5 seconds |
| `QUOTE_CACHE_MS` | `3000` | Server quote cache / in-flight deduplication window, clamped to 1–5 seconds |

Never commit the real `.env` file. For hosted deployment, configure these as private environment variables.

## How updates work
- Finnhub WebSocket trade events are the primary live update source. Portfolio and trade-flow calculations update on each received trade event.
- A 5-second quote snapshot is a fallback only; a newer WebSocket tick is never overwritten by an older snapshot.
- Incoming Finnhub trade events update the displayed price and portfolio valuation immediately when delivered.
- The browser automatically reconnects to the app's WebSocket if its connection drops.
- The server maintains one upstream Finnhub WebSocket connection and shares its trade events with connected dashboard pages.
- The quote fallback makes about 4 requests per minute per open dashboard page at the default 15-second setting. Confirm your Finnhub plan permits the required quote access and real-time ANT trade stream.

The site no longer includes price alerts, Telegram notifications, alert storage or bot configuration. No storage directory or write permission is required.


## Dashboard layout
The page is split into four compact tabbed views: **Overview** (live price, a full regular-session intraday chart backed by Finnhub 1-minute candles plus live trade ticks, provider-supplied day high/low, and drag-to-select period inspection (start/end prices, selected-period high/low and percentage change), position break-even, total trading result, data-quality status and tuition target), **Portfolio** (transaction ledger and collapsed buy/sell planners), **Trade flow** (estimated trade-pressure model), and **Trading & data** (market session, extended-hours prints, quote snapshot, FX converter and connection diagnostics). The selected tab is remembered in browser localStorage. Transaction rows show the calculated unit execution price (gross transaction value divided by shares) as well as total USD value.

## Account-wide wealth reconciliation
The Overview includes a manual Revolut snapshot reconciliation panel. Its initial values are seeded from the user's 27 November 2026 statement and reported GBP balances: starting wealth GBP 3,765, external deposit GBP 252, current savings GBP 1,575, current ANT value GBP 2,947, ending ANT position USD 3,559.97, net broker cash funding USD 3,196.81 (top-ups less withdrawals), and reward USD 575.09. The panel separates ANT share trading P/L from the reward, computes the brokerage account result, estimates GBP translation impact from the implied current and historical conversion rates, and compares the result with total personal wealth change. These are editable manual inputs saved in browser localStorage under `ant_account_reconciliation_v1`. The snapshot does not auto-update with live prices; update the inputs from a new broker statement to refresh the reconciliation. Implied FX rates are estimates based on rounded GBP balances and USD cash flows, not verified individual execution rates; small differences may remain due to rounding, fees, timing or unreported cash movements.

## NASDAQ market clock
The header shows the live New York time using the `America/New_York` time zone, plus a one-second countdown to the next scheduled regular-session close. The standard Nasdaq equity regular session is 9:30 a.m.–4:00 p.m. ET; the countdown deliberately targets the regular close, not the 8:00 p.m. end of after-hours. It turns red for the final 25 minutes. Weekends, common U.S. market holidays and scheduled early closes are accounted for; the 2026 Nasdaq calendar confirms November 27 and December 24 early closes at 1:00 p.m. ET. The clock is a local schedule display, not an exchange status feed, and unscheduled halts or exceptional schedule changes may not be reflected.

## Trading status
The dashboard distinguishes a connected WebSocket transport from receipt of actual ANT trade prints. It marks live trading only after receiving a valid trade event from Finnhub's trade WebSocket. A quote snapshot alone is not treated as proof of the first executed trade. The first-trade record is held in memory and will reset if the Node.js process restarts. A first-trade indication does not mean your broker order has executed; check Revolut for order status and fills.

## Portfolio transaction ledger
The default browser-saved ledger is seeded with the four transactions supplied by the user:
- Buy 38 ANT at USD 83.00.
- Buy 16.39493019 ANT at USD 108.88.
- Sell 16.39493019 ANT at USD 94.52, explicitly matched to the USD 108.88 lot.
- Buy 5 ANT at USD 76.50.

This leaves 43 ANT. At a reference price of USD 85.79, the remaining shares have a cost basis of USD 3,536.50, an average cost of USD 82.244186/share and an unrealised gain of USD 152.47. The earlier sale realised a loss of USD 235.43, leaving an overall trading result of -USD 82.96 before fees and taxes. The remaining-position break-even is USD 82.2442; the overall-history break-even, including the realised loss, is USD 87.7193/share.

The ledger is stored in browser localStorage under `ant_transactions_v1`; the EUR tuition target is stored under `ant_tuition_target_eur`. Users can add transactions, undo the most recent entry and export the ledger as CSV. A CSV export is recommended as a separate backup because browser storage is local to that browser/device and may be cleared. Existing seed transactions have no dates because none were supplied. A sale can include an explicit cost basis per share to close a specific purchase lot; otherwise the ledger uses the current weighted-average cost. Fees are optional and included in realised P/L / cost accounting when entered.

## Tuition benchmark
The dashboard defaults to a EUR 4,700 tuition target and compares it with the current ANT market value converted from USD using the dashboard's Frankfurter USD/EUR reference rate. The difference is displayed as a positive surplus or negative shortfall. This is a market-value benchmark, not reserved cash; selling costs, taxes, FX spreads and price movement can change the amount actually available.

Fixed FX for the existing NPR display: NPR 149.21/USD. The buy planner is hypothetical until the user chooses to record a transaction; no broker order is placed.

## Data limitations
The 5-second quote snapshot is a fallback and does not guarantee that Finnhub's underlying quote is exchange-real-time. Event-driven trade updates depend on Finnhub entitlements, ANT symbol coverage and delivery latency. A connected WebSocket alone does not prove that trade messages are arriving. Neither this app nor a WebSocket guarantees millisecond exchange latency or a complete consolidated tape.


## EUR conversion
The dashboard also displays portfolio market value, invested cost, unrealised P/L and selling-calculator P/L in EUR. The server fetches the USD/EUR reference rate from Frankfurter's v2 API (no API key required) and caches it for one hour. The UI displays the reference-rate date. This is a central-bank/reference rate, not a live executable FX quote; Revolut's actual conversion rate and fees may differ. The existing USD/NPR conversion remains fixed at NPR 149.21 per USD.


## Currency converter
The dashboard includes an interactive multi-currency converter with editable amounts, currency selectors and a swap control. The server retrieves supported currencies from Frankfurter and reference rates from its v2 rates endpoint. Currency lists are cached for 24 hours and rates per base currency for one hour. The converter displays the rate date and source. These are reference rates, not executable bank, card or broker rates. The existing USD/NPR portfolio valuation remains fixed at NPR 149.21 per USD.


## Selling planner
The Overview price chart plots up to 600 actual Finnhub trade ticks received during the current New York session and updates on each incoming trade. The chart is session-only and starts collecting when the dashboard receives ticks; it does not backfill earlier intraday prices. Day high and low are taken from Finnhub's quote snapshot, while the marker shows the latest received trade's position within that provider-supplied range. If a snapshot has not supplied valid high/low values, the range is shown as unavailable rather than inferred from a partial tick sample. This chart is not a provider OHLC candle chart and is not a substitute for a broker execution chart. The Trade flow tab keeps the experimental tick-rule pressure metrics. The old scenario calculator and single-price selling calculator have been removed. The Selling Planner supports multiple hypothetical limit orders, calculates combined proceeds, allocated average-cost basis, estimated realised profit/loss, fees, and remaining shares. It is a planning tool only and does not submit orders.


## Live portfolio P/L and trade pressure
Portfolio unrealised P/L is recalculated on every valid incoming Finnhub trade tick. The latest quote snapshot remains the fallback when trade ticks are unavailable and updates the same calculation. The portfolio card shows the update time and data source. Buying/selling pressure is estimated from tick-rule trade direction and volume, with rolling 60-second and 5-minute views; it is not confirmed aggressor-side volume or full order-book depth.
