import React, { useEffect, useState, useMemo, memo } from 'react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip as RechartsTooltip, ResponsiveContainer, Legend, Brush
} from 'recharts';
import { format, addDays, startOfDay, startOfWeek, startOfMonth, startOfYear, subYears } from 'date-fns';
import { Loader2, AlertCircle } from 'lucide-react';
import { formatCurrency } from '../lib/currency';
import { db, collection, query, where, getDocs } from '../backend';
import type { User } from '../backend';
import { BLEND, moneyWeightedReturn, simulatePerformance, symbolCurrency, type Split } from '../lib/performanceSimulation';

// `tradeCurrency` / `benchmark`: set when holdings from several tabs are simulated
// together (the combined view) - the currency the holding's trades are in, and the
// index its money goes into for the "Own markets" blend.
export interface PerfHolding {
  id: string;
  ticker: string;
  shares: number;
  avg_price: number;
  portfolioType?: string;
  tradeCurrency?: string;
  benchmark?: string;
}
type Holding = PerfHolding;

interface Transaction {
  id: string;
  holdingId: string;
  ticker: string;
  type: string;
  shares: number;
  price: number;
  date: string;
  currency?: string;
  benchmark?: string;
}

export interface PerformanceData { data: any[]; loading: boolean; error: string | null }

interface PerformanceChartProps {
  user: User;
  holdings: Holding[];
  activeCurrency?: string;
  // The combined view: data already simulated by usePerformanceData across every tab.
  combined?: PerformanceData;
  // Lines to compare against (Yahoo symbol -> label); the stock indices by default.
  benchmarks?: Record<string, string>;
  // Keeps this chart's range/lines settings apart from the other tabs' (e.g. 'crypto').
  settingsKey?: string;
}

const BASE_BENCHMARKS: Record<string, string> = {
  '^GSPC': 'S&P 500',
  '^RUT': 'Russell 2000',
  '^IXIC': 'Nasdaq',
  '^DJI': 'Dow Jones',
  'QQQ': 'QQQ'
};
// Combined view: also each tab's money in its own market (Global and the bot in the
// S&P 500, Australia in the ASX 200).
export const COMBINED_BENCHMARKS: Record<string, string> = { ...BASE_BENCHMARKS, [BLEND]: 'Own markets' };
// Crypto tab: the two big coins, plus the S&P 500 (the value view's "your deposits" line uses it).
export const CRYPTO_BENCHMARKS: Record<string, string> = { 'BTC-USD': 'Bitcoin', 'ETH-USD': 'Ethereum', '^GSPC': 'S&P 500' };

// Value view: what your actual deposits and withdrawals, on the same days, would be
// worth in the S&P 500.
const DEPOSITS_LINE = 'S&P 500 · your deposits';

// From the range's first day: the portfolio's value then, moved with the S&P 500
// each day, plus each day's net cash in or out (buys less sells at the prices you
// actually paid, so stock bought with cash already in the account nets out).
function withDepositsLine(rows: any[]) {
  let v = 0;
  return rows.map((d, i) => {
    if (i === 0) v = d.Portfolio;
    else {
      const prev = rows[i - 1];
      const move = prev['S&P 500Index'] > 0 ? d['S&P 500Index'] / prev['S&P 500Index'] : 1;
      const net = (d.grossInvested - prev.grossInvested) - (d.cumulativeWithdrawn - prev.cumulativeWithdrawn);
      v = Math.max(0, v * move + net);
    }
    return { ...d, [DEPOSITS_LINE]: Number(v.toFixed(2)), [`${DEPOSITS_LINE}Index`]: d['S&P 500Index'] };
  });
}

const COLORS: Record<string, string> = {
  portfolio: '#6366f1', // Indigo 500
  '^GSPC': '#10b981', // Emerald 500
  '^RUT': '#f59e0b', // Amber 500
  '^IXIC': '#06b6d4', // Cyan 500
  '^DJI': '#ef4444', // Red 500
  'QQQ': '#ec4899', // Pink 500
  'BTC-USD': '#f7931a', // Bitcoin orange
  'ETH-USD': '#627eea', // Ethereum blue
  [BLEND]: '#a855f7', // Purple 500
};

const readStored = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const writeStored = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch {} };

// Fetches the trades and price history for `holdings` and simulates them day by day.
// `enabled: false` skips it (a chart handed its data already).
export function usePerformanceData({ user, holdings, activeCurrency = 'USD', benchmarks = BASE_BENCHMARKS, enabled = true }: {
  user: User | null; holdings: Holding[]; activeCurrency?: string; benchmarks?: Record<string, string>; enabled?: boolean;
}): PerformanceData {
  const [data, setData] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const BENCHMARKS = benchmarks;

  // Stable dependency key for the heavy simulation
  // We only re-simulate if the specific set of assets or their counts change
  // We don't want to re-simulate just because real-time quotes updated in the dashboard
  const simulationKey = useMemo(() => {
    const assetString = holdings
      .map(h => `${h.id}:${h.ticker}:${h.tradeCurrency ?? ''}:${h.benchmark ?? ''}`)
      .sort()
      .join('|');
    return `${user?.uid}:${assetString}:${Object.keys(benchmarks).join()}`;
  }, [holdings, user?.uid, benchmarks]);

  useEffect(() => {
    if (!enabled || !user) return;
    let isMounted = true;
    
    // We only care about holdings currently visible in the tabs
    const currentHoldingIds = new Set(holdings.map(h => h.id));
    const holdingsMap = Object.fromEntries(holdings.map(h => [h.id, h.ticker]));
    const holdingById = Object.fromEntries(holdings.map(h => [h.id, h]));

    const loadData = async () => {
      if (holdings.length === 0) {
        if (isMounted) {
          setData([]);
          setLoading(false);
        }
        return;
      }

      setLoading(true);
      setError(null);

      try {
        // Fetch all transactions for this user
        const txQ = query(collection(db, 'transactions'), where('userId', '==', user.uid));
        const txSnapshot = await getDocs(txQ);
        const transactions: Transaction[] = txSnapshot.docs
          .map(doc => {
            const data = doc.data();
            return {
              id: doc.id,
              holdingId: data.holdingId,
              ticker: holdingsMap[data.holdingId] || '',
              type: data.type,
              shares: data.shares,
              price: data.price,
              date: data.date,
              currency: holdingById[data.holdingId]?.tradeCurrency,
              benchmark: holdingById[data.holdingId]?.benchmark,
            };
          })
          .filter(tx => currentHoldingIds.has(tx.holdingId) && tx.ticker); // Only for current tab holdings

        if (transactions.length === 0) {
          if (isMounted) {
            setData([]);
            setLoading(false);
          }
          return;
        }

        // Collect all tickers needed
        const tickers = Array.from(new Set(transactions.map(t => t.ticker).filter(Boolean)));
        // Yahoo prices come in each listing's currency; trades on this tab are in the
        // tab's currency. "<CUR>=X" is that currency per US dollar.
        const indexSymbols = Array.from(new Set([
          ...Object.keys(BENCHMARKS).filter(idx => idx !== BLEND),
          ...(BLEND in BENCHMARKS ? transactions.map(t => t.benchmark || '^GSPC') : []),
        ]));
        const tradeCurrencies = transactions.map(t => t.currency).filter((c): c is string => !!c);
        const fxSymbols = Array.from(new Set([...tickers, ...indexSymbols].map(symbolCurrency).concat(activeCurrency, tradeCurrencies)))
          .filter(c => c !== 'USD').map(c => `${c}=X`);
        const allSymbols = Array.from(new Set([...tickers, ...indexSymbols, ...fxSymbols]));

        // Find the earliest transaction date
        const sortedDates = transactions
          .map(t => new Date(t.date).getTime())
          .filter(t => !isNaN(t))
          .sort((a, b) => a - b);
        
        if (sortedDates.length === 0) throw new Error('No valid transaction dates found.');
        
        const earliestDate = new Date(sortedDates[0]);
        const fromStr = format(earliestDate, 'yyyy-MM-dd');
        // Fetch up to today + 1 (exclusive) to ensure we get today's data
        const toStr = format(addDays(new Date(), 2), 'yyyy-MM-dd'); 

        const params = new URLSearchParams({
          symbols: allSymbols.join(','),
          from: fromStr,
          to: toStr
        });

        let res: Response | undefined;
        let retries = 5;
        let lastError = null;
        let historicalData: any = null;

        while (retries > 0 && isMounted) {
          try {
            res = await fetch(`/api/historical-bulk?${params.toString()}`);
            
            const text = await res.text();
            const contentType = res.headers.get('content-type');
            const isJson = (contentType && contentType.includes('application/json')) || 
                           (text.trim().startsWith('{') || text.trim().startsWith('['));

            if (res.ok && isJson) {
              try {
                historicalData = JSON.parse(text);
                break;
              } catch (parseErr) {
                console.warn('JSON parsing failed, treating as invalid: ', parseErr);
              }
            }

            // If we got a 200 but it's not JSON, it's likely the "Starting Server" HTML or a fallback
            const textLower = text.toLowerCase();
            const isHtml = textLower.includes('starting server') || 
                           textLower.includes('<doctype') || 
                           textLower.includes('<html');

            if (res.ok && isHtml) {
              console.warn(`Fetch attempt ${6-retries}: Received HTML instead of JSON. Server might be warming up. Waiting...`);
              await new Promise(r => setTimeout(r, 2000 * (6 - retries)));
              retries--;
              continue;
            }

            if (res.status === 503 || res.status === 429) {
              // Service unavailable or rate limited, wait and retry
              console.warn(`Fetch attempt ${6-retries}: Status ${res.status}. Retrying...`);
              await new Promise(r => setTimeout(r, 2000 * (6 - retries)));
              retries--;
              continue;
            }

            // Other errors
            console.error(`API Error (${res.status}):`, text.slice(0, 200));
            throw new Error(`Failed to fetch historical data: ${res.status} ${res.statusText}. Response: ${text.slice(0, 100)}`);
          } catch (fetchErr: any) {
            if (!isMounted) return;
            lastError = fetchErr;
            console.warn(`Fetch attempt failed (${retries - 1} left):`, fetchErr);
            retries--;
            if (retries === 0) {
              console.warn('Failed to fetch historical data, using fallback map instead of crashing:', fetchErr);
              historicalData = {};
              break;
            }
            await new Promise(r => setTimeout(r, 2000));
          }
        }
        
        if (!isMounted) return;
        if (!historicalData) {
          historicalData = {};
        }

        // Splits, to put trades recorded at the day's real price on Yahoo's adjusted basis.
        let splits: Record<string, Split[]> = {};
        try {
          const sr = await fetch(`/api/splits?symbols=${encodeURIComponent(tickers.join(','))}`);
          if (sr.ok) splits = await sr.json();
        } catch { /* chart still works, just without split adjustment */ }
        if (!isMounted) return;

        const chartData = simulatePerformance({ transactions, historicalData, holdings, allSymbols, earliestDate, benchmarks: BENCHMARKS, activeCurrency, splits });

        if (isMounted) {
          setData(chartData);
          setLoading(false);
        }
      } catch (err: any) {
        if (isMounted) {
          console.error('Error computing performance:', err);
          setError(err.message || 'Failed to compute performance graph.');
          setLoading(false);
        }
      }
    };

    loadData();

    return () => {
      isMounted = false;
    };
  }, [simulationKey, activeCurrency, enabled, Object.keys(benchmarks).join(',')]); // Use simulationKey instead of raw holdings

  return { data, loading, error };
}

export const PerformanceChart: React.FC<PerformanceChartProps> = memo(({ user, holdings, activeCurrency = 'USD', combined, benchmarks, settingsKey }) => {
  const BENCHMARKS = combined ? COMBINED_BENCHMARKS : benchmarks ?? BASE_BENCHMARKS;
  const own = usePerformanceData({ user, holdings, activeCurrency, benchmarks: BENCHMARKS, enabled: !combined });
  const { data, loading, error } = combined ?? own;
  // The combined chart keeps its own settings (it opens on the money-weighted view).
  const key = (name: string) => `portfolio_perf_${combined ? 'combined_' : settingsKey ? `${settingsKey}_` : ''}${name}`;
  const [timeRange, setTimeRange] = useState<string>(() => readStored(key('timerange')) || (combined ? 'All' : '1Y'));
  const [displayMode, setDisplayMode] = useState<'value' | 'percent'>(() => (readStored(key('displaymode')) as 'value' | 'percent') || 'percent');
  const [weightingMethod, setWeightingMethod] = useState<'time' | 'money'>(() => (readStored(key('weighting')) as 'time' | 'money') || (combined ? 'money' : 'time'));
  const [visibleBenchmarks, setVisibleBenchmarks] = useState<Set<string>>(() => {
    const fallback = combined ? ['^IXIC', '^GSPC', BLEND] : benchmarks ? Object.keys(benchmarks).slice(0, 2) : ['^GSPC', '^IXIC'];
    try { return new Set(JSON.parse(readStored(key('benchmarks')) || 'null') ?? fallback); } catch { return new Set(fallback); }
  });

  useEffect(() => { writeStored(key('timerange'), timeRange); }, [timeRange]);
  useEffect(() => { writeStored(key('displaymode'), displayMode); }, [displayMode]);
  useEffect(() => { writeStored(key('weighting'), weightingMethod); }, [weightingMethod]);
  useEffect(() => { writeStored(key('benchmarks'), JSON.stringify(Array.from(visibleBenchmarks))); }, [visibleBenchmarks]);

  const toggleBenchmark = (symbol: string) => {
    setVisibleBenchmarks(prev => {
      const next = new Set(prev);
      if (next.has(symbol)) {
        next.delete(symbol);
      } else {
        next.add(symbol);
      }
      return next;
    });
  };

  const visibleData = useMemo(() => {
    if (data.length === 0) return [];
    if (timeRange === 'All') return data;

    const now = new Date();
    let startDate: Date;
    
    switch (timeRange) {
      case 'Today': startDate = startOfDay(now); break;
      case 'This Week': startDate = startOfWeek(now); break;
      case 'This Month': startDate = startOfMonth(now); break;
      case 'YTD': startDate = startOfYear(now); break;
      case '1Y': startDate = subYears(now, 1); break;
      case '5Y': startDate = subYears(now, 5); break;
      default: startDate = new Date(0);
    }
    
    const startTimestamp = startDate.getTime();
    const startIndex = data.findIndex(d => d.timestamp >= startTimestamp);
    if (startIndex > 0) {
      return data.slice(startIndex - 1);
    } else if (startIndex === 0) {
      return data;
    }
    return [];
  }, [data, timeRange]);

  const filteredData = useMemo(() => {
    if (visibleData.length === 0) return [];
    if (displayMode === 'value') return withDepositsLine(visibleData);

    if (visibleData.length === 0) return [];
    
    const base = visibleData[0];
    const benchmarkNames = Object.values(BENCHMARKS);
    
    if (weightingMethod === 'money') {
      // Cumulative money-weighted return (IRR) from the range start to each point;
      // benchmarks get the same deposits/withdrawals on the same days. Sampled, as
      // each point solves its own IRR.
      const step = Math.max(1, Math.ceil(visibleData.length / 160));
      const rows = [];
      for (let i = step; i < visibleData.length + step - 1; i += step) {
        const j = Math.min(i, visibleData.length - 1);
        const slice = visibleData.slice(0, j + 1);
        const result: any = { ...visibleData[j] };
        result.Portfolio = (moneyWeightedReturn(slice, 'Portfolio')?.cumulative ?? 0) * 100;
        benchmarkNames.forEach(name => { result[name] = (moneyWeightedReturn(slice, `${name}Cash`)?.cumulative ?? 0) * 100; });
        rows.push(result);
        if (j === visibleData.length - 1) break;
      }
      return [{ ...base, Portfolio: 0, ...Object.fromEntries(benchmarkNames.map(n => [n, 0])) }, ...rows];
    }

    // Time-weighted
    return visibleData.map(d => {
      const result = { ...d };
      result.Portfolio = ((d.PortfolioIndex / (base.PortfolioIndex || 100)) - 1) * 100;
      benchmarkNames.forEach(name => {
        const baseIdx = base[`${name}Index`] || 100;
        const currentIdx = d[`${name}Index`] || 100;
        result[name] = ((currentIdx / baseIdx) - 1) * 100;
      });
      return result;
    });
  }, [data, timeRange, displayMode, weightingMethod]);

  const summary = useMemo(() => {
    if (visibleData.length === 0) return null;
    if (visibleData.length === 1) {
      return {
        portfolio: 0,
        benchmarks: Object.entries(BENCHMARKS).reduce((acc, [symbol, name]) => {
          acc[name] = 0;
          return acc;
        }, {} as Record<string, number>)
      };
    }
    const start = visibleData[0];
    const end = visibleData[visibleData.length - 1];
    
    if (weightingMethod === 'money') {
      // Annual IRR for a year or more; shorter ranges show the actual return, as
      // annualising a few weeks or months exaggerates it.
      const pick = (key: string) => {
        const m = moneyWeightedReturn(visibleData, key);
        if (!m) return 0;
        return (m.days >= 365 ? m.annual : m.cumulative) * 100;
      };
      const span = (Date.parse(end.date) - Date.parse(start.date)) / 864e5;
      return {
        portfolio: pick('Portfolio'),
        perYear: span >= 365,
        benchmarks: Object.entries(BENCHMARKS).reduce((acc, [symbol, name]) => {
          acc[name] = pick(`${name}Cash`);
          return acc;
        }, {} as Record<string, number>)
      };
    }

    // Time-weighted return calculation
    const calculateReturn = (currentIdx: number, baseIdx: number) => {
      if (!baseIdx) return 0;
      return ((currentIdx / baseIdx) - 1) * 100;
    };

    return {
      portfolio: calculateReturn(end.PortfolioIndex, start.PortfolioIndex),
      benchmarks: Object.entries(BENCHMARKS).reduce((acc, [symbol, name]) => {
        acc[name] = calculateReturn(end[`${name}Index`], start[`${name}Index`]);
        return acc;
      }, {} as Record<string, number>)
    };
  }, [filteredData, weightingMethod]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center p-12 h-64 bg-white rounded-xl border border-zinc-200">
        <Loader2 className="w-8 h-8 text-indigo-500 animate-spin mb-4" />
        <p className="text-zinc-500 font-medium">Computing performance...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center p-12 h-64 bg-rose-50 rounded-xl border border-rose-100">
        <AlertCircle className="w-8 h-8 text-rose-500 mb-2" />
        <p className="text-rose-700 font-medium">{error}</p>
      </div>
    );
  }

  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center p-12 h-64 bg-white rounded-xl border border-zinc-200">
        <p className="text-zinc-500">No transaction history available.</p>
      </div>
    );
  }

  const CustomTooltip = ({ active, payload, label }: any) => {
    if (active && payload && payload.length) {
      // Only show visible lines in tooltip
      const visiblePayload = payload.filter((entry: any) => {
        if (entry.dataKey === 'Portfolio') return true;
        const benchmarkSymbol = Object.keys(BENCHMARKS).find(
          key => BENCHMARKS[key as keyof typeof BENCHMARKS] === entry.name
        );
        return benchmarkSymbol ? visibleBenchmarks.has(benchmarkSymbol) : true;
      });

      if (visiblePayload.length === 0) return null;

      return (
        <div className="bg-white p-4 border border-zinc-200 shadow-xl rounded-lg text-sm">
          <p className="font-bold text-zinc-900 mb-2 border-b border-zinc-100 pb-2">{label}</p>
          {visiblePayload.map((entry: any, index: number) => (
            <div key={index} className="flex justify-between items-center mb-1 gap-6">
              <span style={{ color: entry.color }} className="font-medium flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: entry.color }}></span>
                {entry.name}
              </span>
              <span className="font-bold tabular-nums">
                {displayMode === 'percent' 
                  ? `${entry.value > 0 ? '+' : ''}${entry.value.toFixed(2)}%`
                  : (
                    <div className="flex flex-col items-end">
                      <span>{formatCurrency(entry.value, activeCurrency)}</span>
                      {filteredData.length > 0 && (
                        <span className={`text-[10px] ${
                          (() => {
                            const base = filteredData[0];
                            const current = payload[0].payload;
                            let ret = 0;
                            
                            if (weightingMethod === 'money') {
                              const drawnSinceBase = current.cumulativeWithdrawn - base.cumulativeWithdrawn;
                              const investedSinceBase = current.grossInvested - base.grossInvested;
                              const startVal = entry.name === 'Portfolio' ? base.Portfolio : base[entry.name];
                              const totalBasis = (startVal || 1) + investedSinceBase;
                              const val = entry.name === 'Portfolio' ? current.Portfolio : current[entry.name];
                              ret = (((val + drawnSinceBase) / totalBasis) - 1) * 100;
                            } else {
                              const baseIdx = entry.name === 'Portfolio' ? base.PortfolioIndex : base[`${entry.name}Index`];
                              const currentIdx = entry.name === 'Portfolio' ? current.PortfolioIndex : current[`${entry.name}Index`];
                              ret = ((currentIdx / (baseIdx || 100)) - 1) * 100;
                            }
                            
                            return ret >= 0 ? 'text-emerald-500' : 'text-rose-500';
                          })()
                        }`}>
                          {(() => {
                            const base = filteredData[0];
                            const current = payload[0].payload;
                            let ret = 0;

                            if (weightingMethod === 'money') {
                              const drawnSinceBase = current.cumulativeWithdrawn - base.cumulativeWithdrawn;
                              const investedSinceBase = current.grossInvested - base.grossInvested;
                              const startVal = entry.name === 'Portfolio' ? base.Portfolio : base[entry.name];
                              const totalBasis = (startVal || 1) + investedSinceBase;
                              const val = entry.name === 'Portfolio' ? current.Portfolio : current[entry.name];
                              ret = (((val + drawnSinceBase) / totalBasis) - 1) * 100;
                            } else {
                              const baseIdx = entry.name === 'Portfolio' ? base.PortfolioIndex : base[`${entry.name}Index`];
                              const currentIdx = entry.name === 'Portfolio' ? current.PortfolioIndex : current[`${entry.name}Index`];
                              ret = ((currentIdx / (baseIdx || 100)) - 1) * 100;
                            }

                            return `${ret >= 0 ? '+' : ''}${ret.toFixed(2)}%`;
                          })()}
                        </span>
                      )}
                    </div>
                  )
                }
              </span>
            </div>
          ))}
        </div>
      );
    }
    return null;
  };

  const isDark = document.documentElement.classList.contains('dark');
  const chartStroke = isDark ? '#27272a' : '#E5E7EB';
  const chartText = isDark ? '#a1a1aa' : '#6B7280';
  const chartBrushFill = isDark ? '#18181b' : '#F9FAFB';

  return (
    <div className="w-full h-full min-h-[350px] flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-4 mb-4">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex bg-zinc-100 p-1 rounded-xl">
            <button onClick={() => setDisplayMode('value')} className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-all ${displayMode === 'value' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'}`}>Value ({activeCurrency})</button>
            <button onClick={() => setDisplayMode('percent')} className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-all ${displayMode === 'percent' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'}`}>% Gain</button>
          </div>

          {displayMode === 'percent' && (
            <div className="flex items-center gap-2 bg-zinc-100 p-1 rounded-xl pl-3">
              <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">Calculation:</span>
              <div className="flex">
                <button onClick={() => setWeightingMethod('time')} className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-all ${weightingMethod === 'time' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'}`} title="Time-Weighted Return">TWR</button>
                <button onClick={() => setWeightingMethod('money')} className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-all ${weightingMethod === 'money' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'}`} title="Money-Weighted Return (IRR): your actual return given when money went in and out; benchmarks get the same deposits and withdrawals">MWR</button>
              </div>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            {Object.entries(BENCHMARKS).map(([symbol, name]) => {
              const isVisible = visibleBenchmarks.has(symbol);
              const color = COLORS[symbol as keyof typeof COLORS];
              return (
                <button
                  key={symbol}
                  onClick={() => toggleBenchmark(symbol)}
                  className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[10px] font-bold transition-all ${
                    isVisible 
                      ? 'bg-white border-zinc-200 text-zinc-700 shadow-sm' 
                      : 'bg-zinc-50 border-zinc-100 text-zinc-300 grayscale'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: isVisible ? color : '#e4e4e7' }}></span>
                  {name}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex bg-zinc-100 p-1 rounded-xl">
          {['Today', 'This Week', 'This Month', 'YTD', '1Y', '5Y', 'All'].map(range => (
            <button key={range} onClick={() => setTimeRange(range)} className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-all ${timeRange === range ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'}`}>{range}</button>
          ))}
        </div>
      </div>

      {summary && (
        <div className="flex flex-wrap items-center gap-4 mb-6 p-4 bg-zinc-50/50 rounded-xl border border-zinc-100">
          <div className="flex flex-col">
            <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider mb-1">{weightingMethod === 'time' ? 'Time-Weighted' : 'Money-Weighted (IRR)'} Portfolio Return ({timeRange}){weightingMethod === 'money' ? ((summary as any).perYear ? ' · per year' : ' · actual') : ''}</span>
            <div className={`text-xl font-black tabular-nums ${summary.portfolio >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
              {summary.portfolio >= 0 ? '+' : ''}{summary.portfolio.toFixed(2)}%
            </div>
          </div>
          <div className="w-px h-8 bg-zinc-200 mx-2 hidden sm:block"></div>
          <div className="flex flex-wrap gap-4">
            {Object.entries(BENCHMARKS).map(([symbol, name]) => {
              if (!visibleBenchmarks.has(symbol)) return null;
              const ret = summary.benchmarks[name];
              return (
                <div key={symbol} className="flex flex-col">
                  <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider mb-1">{name}</span>
                  <div className={`text-sm font-bold tabular-nums ${ret >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                    {ret >= 0 ? '+' : ''}{ret.toFixed(2)}%
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {displayMode === 'value' && filteredData.length > 1 && filteredData[0][DEPOSITS_LINE] !== undefined && (() => {
        const end = filteredData[filteredData.length - 1];
        const mine = end.Portfolio, index = end[DEPOSITS_LINE], diff = mine - index;
        return (
          <p className="-mt-3 mb-4 text-xs text-zinc-500" title="Your portfolio's value at the start of the range, plus every deposit and withdrawal since on the same dates, as if it had all been in the S&P 500 instead (price only, dividends not included).">
            The same money in the S&P 500 would be worth <span className="font-semibold text-zinc-800 dark:text-zinc-200">{formatCurrency(index, activeCurrency)}</span> today, vs your <span className="font-semibold text-zinc-800 dark:text-zinc-200">{formatCurrency(mine, activeCurrency)}</span>{' '}
            (<span className={diff >= 0 ? 'text-emerald-600' : 'text-rose-600'}>{diff >= 0 ? '+' : '−'}{formatCurrency(Math.abs(diff), activeCurrency)}</span> {diff >= 0 ? 'ahead' : 'behind'}).
          </p>
        );
      })()}

      <div className="flex-1 w-full min-h-[300px]">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={filteredData} margin={{ top: 10, right: 10, left: 10, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={chartStroke} />
            <XAxis dataKey="displayDate" tick={{ fontSize: 11, fill: chartText }} tickMargin={10} minTickGap={30} axisLine={false} tickLine={false} />
            <YAxis tickFormatter={(value) => displayMode === 'percent' ? `${value.toFixed(0)}%` : formatCurrency(value, activeCurrency, true)} tick={{ fontSize: 11, fill: chartText }} domain={['auto', 'auto']} axisLine={false} tickLine={false} width={displayMode === 'percent' ? 60 : 70} />
            <RechartsTooltip content={<CustomTooltip />} />
            <Legend wrapperStyle={{ fontSize: '12px', paddingTop: '10px' }} iconType="circle" />
            <Brush 
              dataKey="displayDate" 
              height={30} 
              stroke={chartStroke}
              fill={chartBrushFill}
              travellerWidth={10}
              gap={5}
            >
              <LineChart>
                <Line type="monotone" dataKey="Portfolio" stroke="#6366f1" strokeWidth={1} dot={false} />
              </LineChart>
            </Brush>
            <Line type="monotone" dataKey="Portfolio" stroke={COLORS.portfolio} strokeWidth={3} dot={false} activeDot={{ r: 6, strokeWidth: 0 }} />
            {displayMode === 'value' && (
              <Line type="monotone" dataKey={DEPOSITS_LINE} stroke={COLORS['^GSPC']} strokeWidth={2} strokeDasharray="6 4" dot={false} activeDot={{ r: 4, strokeWidth: 0 }} />
            )}
            {Object.entries(BENCHMARKS).map(([symbol, name]) => (
              visibleBenchmarks.has(symbol) && (
                <Line 
                  key={symbol} 
                  type="monotone" 
                  dataKey={name} 
                  stroke={COLORS[symbol as keyof typeof COLORS]} 
                  strokeWidth={1.5} 
                  dot={false} 
                  strokeOpacity={0.7} 
                  activeDot={{ r: 4, strokeWidth: 0 }} 
                />
              )
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
});
