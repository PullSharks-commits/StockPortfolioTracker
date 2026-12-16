// Read-only REST endpoint exposing the owner's current portfolio, for scripts and
// other tools (the bot, cron jobs) that can't do the app's Neon Auth sign-in.
//
//   GET /api/v1/portfolio
//   Authorization: Bearer <PORTFOLIO_API_TOKEN>
//
// Returns every tab - Global, Australia and the Trading Bot (from the bot's own
// dashboard) - valued at live Yahoo prices, with per-tab and combined totals in USD
// and AUD. Changes nothing. The token lives in .env (PORTFOLIO_API_TOKEN); with it
// unset the endpoint answers 503. Responses are cached for 30 s.
//
// Valuation follows the app: market value at the latest price (pre/post-market
// when that's the live session), unrealized P&L against the holding's average cost,
// both converted to USD at today's rate. A holding Yahoo can't price is valued at
// its average cost and marked price_source "cost".

import { quotesWithOvernight } from './server-overnight';
import { dayChangeBase } from './server-day-change';
import type { Express, Request, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { ownerEmail } from './server-auth';

type Yahoo = { quote: (symbols: any, q?: any, o?: any) => Promise<any> };

const TABS = [
  { id: 'global', label: 'Global Portfolio', cashCurrency: 'USD' },
  { id: 'australia', label: 'Australia Investment', cashCurrency: 'AUD' },
  { id: 'crypto', label: 'Crypto', cashCurrency: 'USD' },
  { id: 'bot', label: 'Trading Bot', cashCurrency: 'USD' },
] as const;
const CACHE_MS = 30_000;

const round = (n: number | null | undefined, dp = 2) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** dp) / 10 ** dp);
const digest = (s: string) => createHash('sha256').update(s).digest();

function tokenOk(req: Request) {
  const want = (process.env.PORTFOLIO_API_TOKEN || '').trim();
  const header = req.headers.authorization || '';
  const got = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!want || !got) return false;
  return timingSafeEqual(digest(got), digest(want)); // equal-length compare, no timing leak
}

interface Row { tab: string; ticker: string; shares: number; avgCost: number; currency: string | null; brokers: Record<string, number> | null }

export function registerPortfolioApiRoutes(app: Express, deps: {
  yahooFinance: Yahoo;
  yahooWithRetry: <T>(fn: () => Promise<T>) => Promise<T>;
}) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const botUrl = (process.env.BOT_DASHBOARD_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
  let cache: { at: number; body: any } | null = null;
  let inFlight: Promise<any> | null = null;

  async function ownerId(): Promise<string | null> {
    const email = ownerEmail();
    if (!email) return null;
    const { rows } = await pool.query(
      `SELECT id::text AS id FROM neon_auth."user" WHERE lower(email) = $1 AND "emailVerified" = true LIMIT 1`, [email]);
    return rows[0]?.id ?? null;
  }

  async function loadRows(userId: string): Promise<{ rows: Row[]; botError: string | null }> {
    const { rows } = await pool.query(
      `SELECT portfolio_type, ticker, shares, avg_price, avg_price_currency, brokers
         FROM holdings WHERE user_id = $1 AND shares <> 0 AND portfolio_type IN ('global', 'australia', 'crypto')
        ORDER BY portfolio_type, sort_order NULLS LAST, ticker`, [userId]);
    const out: Row[] = rows.map((r: any) => ({
      tab: r.portfolio_type, ticker: String(r.ticker).toUpperCase(), shares: Number(r.shares),
      avgCost: Number(r.avg_price) || 0, currency: r.avg_price_currency || null, brokers: r.brokers ?? null,
    }));
    // The bot's positions aren't stored in the database: they come from its dashboard.
    let botError: string | null = null;
    try {
      const snap: any = await fetch(`${botUrl}/api/positions`, { signal: AbortSignal.timeout(10_000) }).then(r => r.json());
      for (const p of snap?.positions ?? []) {
        if (!(Number(p.qty) > 0) || p.pending_confirmation) continue; // unfilled entry: no shares yet
        out.push({ tab: 'bot', ticker: String(p.symbol).toUpperCase(), shares: Number(p.qty), avgCost: Number(p.entry_price) || 0, currency: 'USD', brokers: { Webull: Number(p.qty) } });
      }
      const cash = snap?.totals?.remaining_cash;
      if (typeof cash === 'number' && cash !== 0) out.push({ tab: 'bot', ticker: 'CASH', shares: cash, avgCost: 1, currency: 'USD', brokers: null });
    } catch (e: any) {
      botError = `Trading bot dashboard not reachable (${e?.name || 'error'}); bot tab omitted.`;
    }
    return { rows: out, botError };
  }

  async function quotes(symbols: string[]) {
    const out = new Map<string, any>();
    if (!symbols.length) return out;
    const list: any[] = await deps.yahooWithRetry(() => quotesWithOvernight(deps.yahooFinance, symbols))
      .catch(async () => {
        // One bad symbol fails the bulk call; fetch one by one instead.
        const each = await Promise.all(symbols.map(s => quotesWithOvernight(deps.yahooFinance, [s]).then(r => r[0]).catch(() => null)));
        return each.filter(Boolean);
      });
    for (const q of list) if (q?.symbol) out.set(String(q.symbol).toUpperCase(), q);
    return out;
  }

  // The price the app shows: pre-market, after-hours or overnight when that's the live session.
  function livePrice(q: any): number | null {
    if (!q) return null;
    if (q.marketState === 'OVERNIGHT' && q.overnightMarketPrice) return q.overnightMarketPrice;
    if (q.marketState === 'PRE' && q.preMarketPrice) return q.preMarketPrice;
    if (['POST', 'POSTPOST', 'CLOSED'].includes(q.marketState) && q.postMarketPrice) return q.postMarketPrice;
    return typeof q.regularMarketPrice === 'number' ? q.regularMarketPrice : null;
  }

  async function build() {
    const userId = await ownerId();
    if (!userId) throw Object.assign(new Error('Owner account not found (BOT_OWNER_EMAIL).'), { status: 503 });
    const { rows, botError } = await loadRows(userId);

    const tickers = [...new Set(rows.filter(r => r.ticker !== 'CASH').map(r => r.ticker))];
    const q = await quotes(tickers);

    const currencyOf = (r: Row) => {
      if (r.ticker === 'CASH') return r.currency || TABS.find(t => t.id === r.tab)!.cashCurrency;
      return (q.get(r.ticker)?.currency || r.currency || (r.ticker.endsWith('.AX') ? 'AUD' : 'USD')).toUpperCase();
    };
    // Currencies to convert: each holding's trading currency, its cost currency, and AUD.
    const ccys = new Set<string>(['AUD']);
    for (const r of rows) { ccys.add(currencyOf(r)); if (r.currency) ccys.add(r.currency.toUpperCase()); }
    ccys.delete('USD');
    const fxQuotes = await quotes([...ccys].map(c => `${c}USD=X`));
    const toUsd: Record<string, number> = { USD: 1 };
    for (const c of ccys) {
      const rate = fxQuotes.get(`${c}USD=X`)?.regularMarketPrice;
      if (typeof rate === 'number' && rate > 0) toUsd[c] = rate;
    }
    const missingFx = [...ccys].filter(c => !toUsd[c]);
    const usd = (amount: number, ccy: string) => (toUsd[ccy] ? amount * toUsd[ccy] : null);

    const tabs = TABS.map(t => {
      const holdings = rows.filter(r => r.tab === t.id).map(r => {
        const ccy = currencyOf(r);
        const costCcy = (r.currency || ccy).toUpperCase();
        const quote = q.get(r.ticker);
        const live = r.ticker === 'CASH' ? 1 : livePrice(quote);
        // Without a market price, value at cost (in the trading currency).
        const costInCcy = costCcy === ccy ? r.avgCost : (toUsd[costCcy] && toUsd[ccy] ? r.avgCost * toUsd[costCcy] / toUsd[ccy] : r.avgCost);
        const price = live ?? costInCcy;
        const prev = r.ticker === 'CASH' ? 1 : (dayChangeBase(quote) ?? null);
        const value = r.shares * price;
        const costBasis = r.shares * r.avgCost; // in costCcy
        const valueUsd = usd(value, ccy);
        const costUsd = usd(costBasis, costCcy);
        const dayUsd = prev != null && r.ticker !== 'CASH' ? usd(r.shares * (price - prev), ccy) : 0;
        return {
          ticker: r.ticker,
          name: r.ticker === 'CASH' ? 'Cash' : (quote?.longName || quote?.shortName || null),
          shares: round(r.shares, 6),
          currency: ccy,
          price: round(price, 4),
          previous_close: round(prev, 4),
          price_source: r.ticker === 'CASH' ? 'cash' : live != null ? 'yahoo' : 'cost',
          market_state: r.ticker === 'CASH' ? null : (quote?.marketState ?? null),
          market_value: round(value),
          avg_cost: round(r.avgCost, 4),
          cost_currency: costCcy,
          cost_basis: round(costBasis),
          market_value_usd: round(valueUsd),
          cost_basis_usd: round(costUsd),
          unrealized_pnl_usd: r.ticker === 'CASH' || valueUsd == null || costUsd == null ? 0 : round(valueUsd - costUsd),
          unrealized_pnl_pct: r.ticker === 'CASH' || !costUsd || valueUsd == null ? null : round(((valueUsd - costUsd) / costUsd) * 100),
          day_change_usd: round(dayUsd),
          brokers: r.brokers,
        };
      }).sort((a, b) => (b.market_value_usd ?? 0) - (a.market_value_usd ?? 0));
      const sum = (k: 'market_value_usd' | 'cost_basis_usd' | 'unrealized_pnl_usd' | 'day_change_usd') =>
        holdings.reduce((acc, h) => acc + (h[k] ?? 0), 0);
      const value = sum('market_value_usd');
      const cost = holdings.filter(h => h.ticker !== 'CASH').reduce((a, h) => a + (h.cost_basis_usd ?? 0), 0);
      for (const h of holdings) (h as any).weight_pct = value ? round(((h.market_value_usd ?? 0) / value) * 100) : null;
      return {
        tab: t.id, label: t.label,
        available: t.id !== 'bot' || !botError,
        totals: {
          market_value_usd: round(value),
          market_value_aud: toUsd.AUD ? round(value / toUsd.AUD) : null,
          cost_basis_usd: round(cost),
          unrealized_pnl_usd: round(sum('unrealized_pnl_usd')),
          day_change_usd: round(sum('day_change_usd')),
          cash_usd: round(holdings.filter(h => h.ticker === 'CASH').reduce((a, h) => a + (h.market_value_usd ?? 0), 0)),
          positions: holdings.filter(h => h.ticker !== 'CASH').length,
        },
        holdings,
      };
    });

    const total = (k: keyof (typeof tabs)[number]['totals']) => tabs.reduce((a, t) => a + Number(t.totals[k] ?? 0), 0);
    const warnings = [
      ...(botError ? [botError] : []),
      ...(missingFx.length ? [`No exchange rate for ${missingFx.join(', ')}: those holdings have no USD value.`] : []),
      ...tabs.flatMap(t => t.holdings.filter(h => h.price_source === 'cost').map(h => `${h.ticker} (${t.tab}): no market price, valued at average cost.`)),
    ];
    return {
      as_of: new Date().toISOString(),
      base_currency: 'USD',
      fx_to_usd: Object.fromEntries(Object.entries(toUsd).map(([k, v]) => [k, round(v, 6)])),
      totals: {
        market_value_usd: round(total('market_value_usd')),
        market_value_aud: toUsd.AUD ? round(total('market_value_usd') / toUsd.AUD) : null,
        cost_basis_usd: round(total('cost_basis_usd')),
        unrealized_pnl_usd: round(total('unrealized_pnl_usd')),
        day_change_usd: round(total('day_change_usd')),
        cash_usd: round(total('cash_usd')),
      },
      tabs,
      warnings,
    };
  }

  app.get('/api/v1/portfolio', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!(process.env.PORTFOLIO_API_TOKEN || '').trim()) return res.status(503).json({ error: 'PORTFOLIO_API_TOKEN is not set on the server.' });
    if (!tokenOk(req)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ error: 'Missing or invalid API token.' });
    }
    try {
      if (!cache || Date.now() - cache.at > CACHE_MS) {
        inFlight ??= build().finally(() => { inFlight = null; });
        cache = { at: Date.now(), body: await inFlight };
      }
      const tab = typeof req.query.tab === 'string' ? req.query.tab.toLowerCase() : '';
      if (tab) {
        const t = cache.body.tabs.find((x: any) => x.tab === tab);
        if (!t) return res.status(400).json({ error: `Unknown tab "${tab}". Use global, australia, crypto or bot.` });
        return res.json({ as_of: cache.body.as_of, base_currency: 'USD', fx_to_usd: cache.body.fx_to_usd, ...t, warnings: cache.body.warnings });
      }
      res.json(cache.body);
    } catch (e: any) {
      console.error('[portfolio-api]', e?.message || e);
      res.status(e?.status || 500).json({ error: e?.status ? e.message : 'Could not build the portfolio.' });
    }
  });
}
