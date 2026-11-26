# Architecture

Stock Portfolio Tracker is a single-user-style web app for tracking stock
portfolios (Global in USD, Australia in AUD) plus a read-only view of an
automated trading bot's positions. It is one Node process that serves both the
React frontend and a JSON API, with user data in Neon Postgres and market data
pulled from Yahoo Finance and Finnhub.

Originally generated in Google AI Studio on Firebase (Auth + Firestore); moved
to Neon in `902d487`. Much of the code still reads like Firestore because the
data layer deliberately kept that API shape (see [Data layer](#data-layer)).

## System overview

```mermaid
flowchart LR
  subgraph Browser
    UI["React SPA<br/>src/App.tsx + components"]
    BE["src/backend.ts<br/>Firestore-shaped data API"]
    BOTC["src/botPortfolio.ts"]
    UI --> BE
    UI --> BOTC
    BOTC --> BE
  end

  subgraph Server["Node server (server.ts, :3000)"]
    AUTH["server-auth.ts<br/>JWT check on all /api"]
    DATA["server-data.ts<br/>/api/data/*"]
    BOT["server-bot.ts<br/>/api/bot/*"]
    MKT["market data routes<br/>/api/quotes, /api/historical-bulk, ..."]
    WS["/api/ws<br/>price stream"]
    AI["/api/ai-analyze"]
    CACHE[("SQLite<br/>portfolio.db<br/>price cache")]
    DATA --> AUTH
    BOT --> AUTH
    MKT --> AUTH
    MKT --> CACHE
  end

  NA["Neon Auth<br/>(Better Auth, Google OAuth)"]
  PG[("Neon Postgres")]
  YF["Yahoo Finance"]
  FH["Finnhub<br/>REST + WebSocket"]
  LLM["Gemini / Anthropic /<br/>OpenAI / DeepSeek"]
  TB["TradingBot dashboard<br/>positions_dashboard.py :8765"]

  UI -- "sign in / session / JWT" --> NA
  BE -- "Bearer JWT" --> DATA
  BOTC -- "Bearer JWT" --> BOT
  UI --> MKT
  UI <-- "trades" --> WS
  UI --> AI
  AUTH -. "JWKS" .-> NA
  DATA --> PG
  BOT --> TB
  MKT --> YF
  MKT --> FH
  WS <--> FH
  AI --> LLM
```

## Runtime

| | |
|---|---|
| Dev | `npm run dev` → `tsx server.ts`; Vite runs as Express middleware (HMR) |
| Prod | `npm run build` (Vite client → `dist/`, esbuild server → `dist/server.mjs`), `npm start` |
| Port | `3000`, bound to `127.0.0.1` (reached through Tailscale; `HOST=0.0.0.0` for the LAN) |
| Schema | `npm run db:migrate` applies `db/schema.sql` (idempotent) |
| Config | `.env` (gitignored); names listed in `.env.example` |
| Always on | launchd agent `com.sumitnarayan.portfoliotracker` (`launchd/`, runs `scripts/run-server.sh`): runs the production build (rebuilding when sources are newer) from login, restarts it if it exits, keeps the Mac awake while it runs; output in `logs/server.log`. Restart after server changes with `launchctl kickstart -k gui/$(id -u)/com.sumitnarayan.portfoliotracker` |
| Access | `https://<mac>.<tailnet>.ts.net` (a Neon Auth trusted domain). `scripts/access.sh private` = only the owner's Tailscale devices (Serve, the current setting); `scripts/access.sh public` = the internet (Funnel), still behind sign-in and invites; `status` shows which |

## Repository layout

| Path | What it is |
|---|---|
| `server.ts` | Express app: market-data, AI, email and legacy routes; Finnhub/WebSocket relay; Vite/static hosting |
| `server-auth.ts` | Neon Auth JWT verification (JWKS), the `/api` sign-in gate, owner check |
| `server-account.ts` | `/api/me` (who am I, owner? invited?) and account deletion |
| `server-access.ts` | Invite-only access: the owner's invite list (`/api/invites`) and the check on every route |
| `server-analyses.ts` | Saved Notes (AI analyses), per user |
| `server-legal.ts` | Public `/privacy` and `/data-deletion` pages |
| `server-data.ts` | Authenticated per-user data API over Postgres (`/api/data/*`) |
| `server-bot.ts` | Owner-only proxy to the TradingBot dashboard (`/api/bot/*`) |
| `server-portfolio-api.ts` | Read-only `GET /api/v1/portfolio` for scripts, behind its own API token (`PORTFOLIO_API_TOKEN`) |
| `server-broker-sync.ts` | Owner-only "Sync with broker" for the Global tab (`/api/broker-sync/*`): reads Schwab (Truthifi MCP, OAuth tokens in `.truthifi-oauth.json`), IBKR and Webull (`TradingBot/broker_holdings.py`), diffs with `src/lib/brokerSync.ts`, applies approved rows as adjustment transactions |
| `server-fundamentals.ts` | SEC EDGAR company financials, normalised and cached (`/api/fundamentals/:ticker`) |
| `server-segments.ts` | Segment / product / geography revenue from filings' XBRL (`/api/company-segments/:ticker`) |
| `server-thesis-tracker.ts` | Owner-only reader for the Thesis Tracker's thesis and report files (`/api/thesis-tracker`) |
| `server-portfolio-fundamentals.ts` | Per-holding TTM figures and return attribution in one call (`/api/portfolio-fundamentals`) |
| `db/schema.sql`, `db/migrate.ts` | Postgres schema and the migration runner |
| `db/import-firebase-export.ts` | One-off copy of a user's Firebase JSON exports into Neon (dry-run by default) |
| `src/main.tsx` | React entry point |
| `src/App.tsx` | Almost the entire UI and client logic (~10k lines): state, portfolio math, widgets, modals |
| `src/backend.ts` | Client data layer: Better Auth client + Firestore-compatible data helpers |
| `src/botPortfolio.ts` | Loads the bot's data, maps it to read-only holdings, bot actions |
| `src/components/` | Extracted widgets: charts, transactions, alerts, bot view, etc. |
| `src/utils/portfolioCalculations.ts`, `src/lib/` | Portfolio math, currency formatting, Fear & Greed index |
| `test*.ts`, `workspace/`, `app/applet/` | Ad-hoc scripts left from AI Studio; not part of the app |

## Authentication

Multi-user and invite-only: anyone with a Google account can sign in, but only
the owner and addresses the owner has invited (Settings → Account, table
`invites`, `server-access.ts`) can use the app; everyone else sees "Invite only".
Invited users start with an empty portfolio. Nothing to configure: Neon Auth
signs people in with Neon's shared Google credentials (Google's consent screen
shows Neon's name).

- **Provider:** Neon Auth (managed Better Auth) on the Neon project's `main`
  branch. `localhost` is trusted by default; other origins (the Tailscale address)
  are added as trusted domains.
- **Browser:** `authClient.signIn.social({ provider: 'google' })` redirects to
  Google and back. `getSession()` returns a short-lived (15 min) EdDSA JWT, which
  the SDK caches and renews. `src/backend.ts` attaches it as `Authorization:
  Bearer` to every request to `/api` (including plain `fetch` calls); the price
  WebSocket passes it as `?token=`.
- **Server:** every `/api` route requires a valid JWT except `/api/health`, company
  logos, the earnings `.ics` feed, Truthifi's OAuth callback and the read-only
  portfolio API (below). `server-auth.ts` verifies it against
  `${NEON_AUTH_BASE_URL}/.well-known/jwks.json` and exposes `{ id, email,
  emailVerified }` via `authedUser(req)`.
- **Owner** (`BOT_OWNER_EMAIL`, verified): the Trading Bot tab, the Thesis Tracker,
  the server's own AI keys and custom AI endpoints. Everyone else brings their own
  AI keys and never sees the owner's tools (`/api/me` tells the client).
- **Users** are stored by Neon Auth in the `neon_auth` schema; app tables key rows
  by `user_id` = JWT `sub`.
- **Limits:** 900 requests per IP per 5 min on `/api`, 1,500 per user (owner
  10,000), AI analysis 40 per user per hour; request bodies 1 MB (10 MB for
  `/api/data` imports, 20 MB for AI statement extraction). The server listens on
  127.0.0.1 only (set `HOST` to change) and trusts `X-Forwarded-For` from that
  local hop, i.e. Tailscale.
- **Portfolio API** (`server-portfolio-api.ts`): `GET /api/v1/portfolio`
  (optionally `?tab=global|australia|bot`) with `Authorization: Bearer
  $PORTFOLIO_API_TOKEN` returns the owner's holdings on every tab, valued at
  live Yahoo prices, with per-tab and combined totals in USD and AUD; the bot tab
  comes from the bot dashboard. Read-only, cached 30 s, 503 when the token is
  unset. For scripts that can't do the Neon Auth sign-in.
- **Leaving:** Settings → Account → Delete my account removes every row for the
  user and their Neon Auth user (`DELETE /api/me`); `/privacy` and
  `/data-deletion` are public pages.

## Data layer

### Storage (Neon Postgres, `db/schema.sql`)

| Table | Kind | Notes |
|---|---|---|
| `holdings` | typed rows | ticker, shares, avg_price, currency, `portfolio_type` (`global`/`australia`), `sort_order`, `updated_at` |
| `transactions` | typed rows | buy/sell, shares, price, date, optional `lot_id`; FK to `holdings` with `ON DELETE CASCADE` |
| `alerts` | typed rows | price alerts: ticker, condition, target price, triggered flag |
| `company_fundamentals`, `company_segments` | shared cache | public SEC data, not per user (see Company fundamentals) |
| `settings` | JSON document per user | tab settings, profile, AI config, table layout, calendar events (`data jsonb`) |
| `backups` | JSON document per user | single-slot undo buffer for "Reset portfolio" |

`settings` and `backups` still carry unused columns from the first schema
(`tabs`/`profile`, `holdings`/`transactions`/`tab`); their content was copied
into `data`.

### Server API (`server-data.ts`)

`/api/data/:collection[/:id]` with `GET` (list with `?field=value` equality
filters, or one), `POST` (create; an array body inserts all rows in one
transaction), `PUT` (create-or-overwrite; `?merge=1` merges), `PATCH`, `DELETE`.

- Every query is scoped with `user_id = <jwt sub>`; client-supplied `userId`
  is ignored. This replaces the old `firestore.rules`.
- Row collections map a fixed set of client field names to columns; unknown
  fields are dropped and values are type-checked.
- Document collections store the body as JSON; merge writes deep-merge nested
  objects (Firestore `setDoc(..., { merge: true })` semantics).
- Upserts with a client-supplied id can never take over another user's row.

### Client (`src/backend.ts`)

Exports the same functions the app used from Firebase: `collection`, `doc`,
`query`, `where`, `getDocs`, `getDoc`, `addDoc`, `setDoc`, `updateDoc`,
`deleteDoc`, `onSnapshot`, `serverTimestamp`, plus `auth`,
`onAuthStateChanged`, `signInWithPopup`, `signOut`. Components therefore only
changed their import path in the migration.

- **`onSnapshot`** is emulated: an initial fetch, then a refetch whenever this
  tab writes to the same collection. Changes made elsewhere appear on reload.
- **`withBatchedUpdates(fn)`** holds back refetches until a multi-step write
  finishes, so listeners never see a holding before its transactions exist.
- **Timestamps** (`updatedAt`, `createdAt`) come back as a `Timestamp`-like
  object with `toDate()`, matching Firestore.
- **Virtual documents** (`setVirtualDocs`) let another source contribute
  read-only documents to query results; the Trading Bot uses this. Any write to
  a virtual id or to the `bot` portfolio is refused client-side.

### Self-heal

`App.tsx` creates an opening "buy" transaction for any holding that has shares
but no transactions. It skips holdings changed in the last minute, re-checks
the database before writing, and never runs twice for one holding, because a
holding is always written a moment before its transactions.

## Market data

All server-side, in `server.ts`, with in-memory caches (quotes 1 min, metadata
24 h, earnings 12 h) and a SQLite cache for historical prices:

| Route | Source | Used for |
|---|---|---|
| `/api/quotes` | Yahoo Finance (Finnhub fallback) | prices, previous close, market state |
| `/api/historical-bulk` | Yahoo Finance + SQLite cache | performance charts, period returns |
| `/api/metadata`, `/api/logo/:symbol` | Yahoo / Finnhub / favicons | sector, industry, logos |
| `/api/earnings`, `/api/dividends`, `/api/calendar/earnings.ics` | Yahoo / Finnhub | calendar widgets and export |
| `/api/financials`, `/api/fear-greed`, `/api/search` | various | stock detail, sentiment, search |

**Live prices:** the server holds one Finnhub WebSocket (only when
`FINNHUB_API_KEY` is set) and relays trades to browsers over `/api/ws`.
Browsers send `{ type: 'subscribe', symbols }` for everything they hold. A
free Finnhub key allows one connection, so running another copy of the app
with the same key makes them disconnect each other. Without a key, prices
only update on page load and Refresh.

## Company fundamentals

Source is SEC EDGAR: the companies' own filed numbers, free, 10+ years deep.
Only SEC registrants are covered (US listings and foreign filers of 20-F/40-F);
exchange-suffixed tickers (`.AX`) and ETFs come back as "none" rather than being
matched to an unrelated US ticker. Requests identify themselves with
`SEC_USER_AGENT_EMAIL` and are spaced 150 ms apart (SEC allows ~10/second; it
answers bursts with a redirect loop).

- **Financials** (`server-fundamentals.ts`, table `company_fundamentals`, 24 h):
  companyfacts XBRL normalised into annual and quarterly periods. Tags are chosen
  per period, periods come from each value's own dates, restatements win, Q2/Q3
  cash flows are derived from year-to-date figures and Q4 as the year minus Q1-Q3.
  `firstFiled` on each value lets valuation history use only numbers known at the
  time (`src/lib/valuation.ts`: point-in-time P/E, EV/Sales, P/FCF, split-adjusted).
- **Segments** (`server-segments.ts`, table `company_segments`): the XBRL instance
  of the last 8 10-Q/10-Ks (3 20-F/40-Fs), read for revenue and operating income by
  segment, product and geography. Labels come from the filing's `MetaLinks.json`.
  Rebuilt only when a new periodic filing appears.
- **Portfolio** (`server-portfolio-fundamentals.ts` + `src/lib/portfolioFundamentals.ts`):
  trailing-twelve-month figures per holding for the table columns (revenue growth,
  operating margin, P/S, P/E) and the "Portfolio as One Company" widget, which adds
  up each holding's stake (position value ÷ market cap) of its company's results.
  Return attribution splits a share's price return exactly into revenue growth,
  share count change and P/S change. Companies whose results are dominated by
  investment gains/losses (e.g. crypto treasuries) are excluded; lenders get no FCF
  or gross margin.

## Thesis Tracker

The owner's Thesis Tracker (`~/Code/ThesisTracker`, override with
`THESIS_TRACKER_DIR`) is a separate daily Claude task that grades each holding's
thesis 🟢/🟡/🔴 from news and earnings. It writes plain files, which
`server-thesis-tracker.ts` parses on every request, so a new run shows up without
any sync step:

- `theses/<TICKER>.md` gives the thesis, pillars, rubric, thesis log and
  `current_rating`.
- `reports/YYYY-MM-DD.md` gives each run's ratings table (rating, change, one-line
  reason) and per-holding detail; the latest report's rating wins, and all reports
  together are the rating history.

`GET /api/thesis-tracker` returns the snapshot and `/api/thesis-tracker/reports/:date`
a full report; both are owner-only (verified `BOT_OWNER_EMAIL`), since the files are
private notes. The app polls every 10 minutes and on focus. Each rating colours
the holding's Asset cell with a badge (Intact / In question / Broken) that opens
the thesis (`ThesisPanel`), the holdings header shows the run date and counts, and
each new run is announced once per browser with its rating changes. The app never
writes to the tracker; theses are edited in their files.

## Trading Bot tab

A third tab backed by the separate TradingBot project's dashboard server
(`positions_dashboard.py`, default `http://127.0.0.1:8765`), which must be
running on the same machine.

- **Proxy (`server-bot.ts`):** forwards an allow-list only:
  `GET /api/bot/positions`, `/trade-history`, `/housekeeping-status`, and
  `POST /api/bot/close-position`, `/run-housekeeping`. The last two **place
  real orders** through the bot.
- **Access:** the bot dashboard has no authentication and this server listens
  on the LAN, while any Google account can sign in. So every bot route requires
  a verified sign-in whose email equals `BOT_OWNER_EMAIL`; if that isn't set,
  the routes return 503. Symbols are validated before forwarding.
- **Client (`src/botPortfolio.ts`):** loads positions and closed trades on
  sign-in, when the tab opens, and every 5 minutes while it is visible. Each
  load can cost the bot a Webull API call, so it doesn't poll faster. The data
  is also published as virtual holdings and transactions, so the combined
  summary includes the bot.
- **View (`BotPortfolioView.tsx`):** totals, realized P&L windows, and a card
  per position with a stop → entry → target bar, priced from the live quote
  stream. Close Position requires typing the symbol to confirm.

## AI features

`POST /api/ai-analyze` (alias `/api/gemini-analyze`) routes a prompt to
Gemini, Anthropic, OpenAI, DeepSeek or a custom endpoint, choosing the
provider from the request or the model name. Keys come from the server's
environment or from the user's own key saved in their settings and sent with
the request. Used for portfolio/stock analysis and extracting holdings from
uploaded broker statements. Saved analyses live in the SQLite `analyses`
table.

## Imports and exports

- **Portfolio JSON / CSV export**, **transaction history CSV / JSON export**.
- **Transaction import** rebuilds holdings from history, routing each row to
  its portfolio tab; it cannot reproduce holdings whose stored values were
  edited without matching transactions.
- **`db/import-firebase-export.ts`** copies holdings and transactions exactly
  as exported from the old Firebase app, linked by original ids, verifying
  totals before committing.

## Configuration

| Variable | Purpose |
|---|---|
| `DATABASE_URL` / `DATABASE_URL_UNPOOLED` | Neon Postgres (pooled for the app, direct for migrations) |
| `NEON_AUTH_BASE_URL` / `VITE_NEON_AUTH_URL` | Neon Auth base URL (server JWT checks / browser client) |
| `CONTACT_EMAIL` | Contact shown on /privacy and /data-deletion (default `BOT_OWNER_EMAIL`) |
| `FINNHUB_API_KEY` | Live price stream and some fallbacks |
| `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY` | AI features |
| `RESEND_API_KEY` | `/api/send-email` (price alerts; signed-in users, sent only to their own verified address) |
| `BOT_DASHBOARD_URL`, `BOT_OWNER_EMAIL` | Trading Bot tab |
| `SEC_USER_AGENT_EMAIL` | Contact email the SEC requires in the User-Agent (company fundamentals) |
| `THESIS_TRACKER_DIR` | Optional path to the Thesis Tracker (default `~/Code/ThesisTracker`) |
| `MYSQL_URL` | Optional MySQL instead of SQLite for the server's own cache tables |

## Known debt

- **`src/App.tsx` is ~10,000 lines** holding most UI, state and business
  logic; changes there are high-risk and slow to review.
- **User-supplied AI API keys** are saved in plain text in the user's
  `settings` document and sent from the browser with each AI request.
- **No live sync between browsers:** `onSnapshot` only refreshes on this tab's
  own writes.
- **Data quality carried over from Firebase:** some holdings don't match their
  transaction history, and a few transactions are dated 1970.
- **No automated tests** in the repo; the data and bot APIs were verified with
  ad-hoc scripts during development. Root-level `test*.ts` files are manual
  probes, not a test suite.
- **`bun.lock`** is stale (still lists Firebase); `package-lock.json` is
  current.
