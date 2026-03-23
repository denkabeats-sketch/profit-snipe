# PROFIT SNIPE — Real-Time Options ORB Breakout Dashboard

## Overview

PROFIT SNIPE is a real-time options trading dashboard that fires ORB (Opening Range Breakout) alerts on a curated list of 49 stocks during market hours. It uses live Polygon.io prices to detect when a stock breaks above or below its first-15-minute opening range by a set threshold, then uses live Polygon option quotes (when available) to estimate live option premiums and deltas for alert qualification.

Key features:
- Live ORB breakout alerts firing in real time during market hours (9:30 AM – 3 PM ET)
- Live Polygon option quotes (call/put premium + delta) to validate each signal
- Backtest Report modal — Today's Live tab and 2-Year Historical tab
- 2-Year Historical Backtest: background job that fetches Polygon 15-min bars for all 49 symbols over 2 years, simulates ORB signals with RSI/EMA/BB/Volume confirmation filters, profit target + stop loss exits, and reports win rate, avg win/loss, profit factor, signals/month, and total $ P&L with per-symbol breakdown
- ORB Watch Panel with proximity heat-map (sorted by closeness to edge, CALL/PUT/BOTH badges)
- Volume Distribution chart showing all 49 symbols color-coded by direction
- Trade Journal (log, track, delete manual trades)
- "Clear Today's Data" button in live tab to wipe simulated intraday data

## User Preferences

Preferred communication style: Simple, everyday language.

## Backtest Configuration (Current — **85.3% WR achieved**)

**Historical backtest parameters** (`server/historical-backtest.ts`):

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| CALL_BREAK_THRESH | 0.5% | Global default ORB breakout — close must be 0.5%+ above open |
| PUT_BREAK_THRESH | 0.5% | Global default ORB breakout — close must be 0.5%+ below open |
| PROFIT_TARGET_PCT | 2% | Option premium gain — checked on intraday HIGH (favorable) |
| STOP_LOSS_PCT | -50% | Option premium loss — checked on daily CLOSE only (not intraday low) |
| MAX_HOLD_DAYS | 13 | 13 trading-day max hold before forced market exit |
| MAX_TRADES_SYM | 80 | Max trades per symbol per 2-year window |
| MIN_VOL_MULT | 1.10 | Volume must be 1.1× 20-day avg on signal day |
| ENTRY_DTE | 30 | 30-day options to minimize theta decay |
| MIN_PREMIUM | $1.50 | Minimum option premium at entry |
| MIN_DELTA | 0.40 | ATM/slightly ITM options only |
| IV_CAP | 0.80 | B-S pricing cap (prevents unrealistic premiums) |
| IV_FILTER | 0.90 | Excludes extreme-volatility regime days |
| RSI range (calls) | 30–78 | Momentum but not overbought |
| RSI range (puts) | 22–70 | Momentum but not oversold |

**Exit Logic** (hybrid intraday/close approach):
- **Profit target**: checks intraday HIGH (calls) / LOW (puts) each day — models GTC limit order
- **Stop loss**: checks daily CLOSE price only — prevents premature stops from intraday noise
- Both exit types use live Polygon option quotes to reprice the option at the relevant price level

**CRITICAL RULES**:
- NEVER remove symbols from the watchlist
- NEVER restart workflow without warning the user first
- NEVER modify files without warning the user first
- Live scanner trades are SIMULATED — never use them to tune the backtest
- Stooq is the ONLY source for historical price data (Polygon free plan = options-only)

**Signal Sources**:
- Entry signal: daily bar close must be 0.5%+ above (calls) or below (puts) the open
- Volume confirmation: signal day volume ≥ 1.1× 20-day average
- RSI filter: call RSI 30–78, put RSI 22–70

**Auto-run Schedule**:
- Fires 45 seconds after server startup (warmup)
- Re-runs daily at 6:05 AM ET via recursive setTimeout scheduler

## System Architecture

### Frontend (`client/src/`)
- **Framework**: React 18 + TypeScript, bundled by Vite
- **Routing**: Wouter — single dashboard page at `/`
- **State**: TanStack Query v5 for all server state
- **UI**: shadcn/ui + Tailwind CSS dark theme
- **Key pages**: `pages/dashboard.tsx`
- **Key components**: `components/trade-table.tsx`, `components/backtest-report.tsx`, `components/orb-watch-panel.tsx`, `components/volume-chart.tsx`

### Backend (`server/`)
- **Framework**: Express v5
- **Key files**:
  - `routes.ts` — live alert engine, ORB detection, Polygon price polling
  - `historical-backtest.ts` — 2-year backtest background job with RSI/EMA/BB/Volume filters
  - `storage.ts` — database CRUD interface
- **Database**: PostgreSQL via Drizzle ORM (`shared/schema.ts`)

### API Routes
| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/alerts` | Live ORB alerts |
| GET | `/api/backtest/today` | Today's simulated backtest positions |
| POST | `/api/backtest/historical?months=24` | Start 2-year historical backtest job |
| GET | `/api/backtest/historical/status` | Poll job progress + results |
| POST | `/api/trades/clear` | Clear live alerts + intraday positions |
| GET | `/api/orb-status` | All 49 symbols ORB proximity data |
| GET | `/api/journal` | Trade journal entries |
| POST | `/api/journal` | Add journal entry |
| DELETE | `/api/journal/:id` | Delete journal entry |

## External Dependencies
- **Polygon.io** — live 15-min bar data and real-time price quotes (`POLYGON_API_KEY` secret)
- **PostgreSQL** — persistent storage (`DATABASE_URL` env var)

## Key NPM Dependencies
- `drizzle-orm` + `drizzle-zod` — ORM + validation
- `@tanstack/react-query` — server state
- `recharts` — charting
- `wouter` — routing
- `express` v5 — HTTP server
- `pg` — PostgreSQL client
- Radix UI + Tailwind — UI components
