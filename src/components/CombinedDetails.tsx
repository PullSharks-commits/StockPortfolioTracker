// Detail panels for the combined summary cards, across all portfolio tabs: holdings
// by value, total and unrealized return by holding, each sale behind Realized Return,
// today's movers, and what makes up Total Gain 6M / YTD / 1Y. An asset held in several
// tabs is one row (sales stay separate). Rows come from the same breakdown the cards
// sum (src/lib/combinedBreakdown.ts), so each panel adds up to its card.

import React, { useState } from 'react';
import { X } from 'lucide-react';
import { clsx } from 'clsx';
import { formatCurrency } from '../lib/currency';
import { consolidateHoldings, inRealizedWindow, realizedByWindow, type CombinedBreakdown, type ConsolidatedHolding, type HoldingBreakdown, type PeriodKey, type RealizedWindow } from '../lib/combinedBreakdown';

export type CombinedDetailKey = 'value' | 'total' | 'return' | 'realized' | 'day' | PeriodKey;

const TAB_LABEL: Record<string, string> = { global: 'Global', australia: 'Australia', crypto: 'Crypto', bot: 'Trading Bot' };
const PERIOD_LABEL: Record<PeriodKey, string> = { sixMonths: '6 months', ytd: 'year to date', oneYear: '1 year' };
const tone = (v: number | null | undefined) => (v == null || Math.abs(v) < 0.005 ? 'text-zinc-500' : v > 0 ? 'text-emerald-600' : 'text-rose-600');
const pct = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`);
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

// Diverging bar around zero (or a plain bar for shares of a whole), scaled to `max`.
function Bar({ v, max, share = false }: { v: number; max: number; share?: boolean }) {
  const w = max > 0 ? Math.min(100, (Math.abs(v) / max) * 100) : 0;
  if (share) {
    return <div className="h-2 w-full min-w-20 rounded bg-zinc-100 dark:bg-zinc-800 overflow-hidden"><div className="h-full bg-indigo-500" style={{ width: `${w}%` }} /></div>;
  }
  return (
    <div className="relative h-2 w-full min-w-20 rounded bg-zinc-100 dark:bg-zinc-800 overflow-hidden" aria-hidden>
      <div className="absolute inset-y-0 left-1/2 w-px bg-zinc-300 dark:bg-zinc-600" />
      {v !== 0 && <div className={clsx('absolute inset-y-0', v > 0 ? 'left-1/2 bg-emerald-500' : 'right-1/2 bg-rose-500')} style={{ width: `${w / 2}%` }} />}
    </div>
  );
}

// `secondary` columns are hidden on phones so each row's key figures fit.
interface Column<T> { label: string; align?: 'left' | 'right'; cell: (r: T) => React.ReactNode; className?: string; wide?: boolean; secondary?: boolean }

function Table<T>({ rows, columns, rowKey, footer }: { rows: T[]; columns: Column<T>[]; rowKey: (r: T) => string; footer?: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-[11px] uppercase tracking-wider text-zinc-400 border-b border-zinc-100 dark:border-zinc-800">
            {columns.map((c, i) => (
              <th key={c.label} className={clsx('py-2 font-medium whitespace-nowrap', c.align === 'right' ? 'text-right' : 'text-left', i === 0 ? 'pl-4 pr-3 sticky left-0 bg-white dark:bg-zinc-900' : 'px-3', c.wide && 'w-1/4', c.secondary && 'hidden sm:table-cell')}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {rows.map(r => (
            <tr key={rowKey(r)} className="hover:bg-zinc-50/60 dark:hover:bg-zinc-800/40">
              {columns.map((c, i) => (
                <td key={c.label} className={clsx('py-2.5 whitespace-nowrap', c.align === 'right' ? 'text-right' : 'text-left', i === 0 ? 'pl-4 pr-3 sticky left-0 bg-white dark:bg-zinc-900 font-semibold text-zinc-900 dark:text-zinc-100' : 'px-3', c.className, c.secondary && 'hidden sm:table-cell')}>{c.cell(r)}</td>
              ))}
            </tr>
          ))}
        </tbody>
        {footer}
      </table>
    </div>
  );
}

export function CombinedDetails({ detail, breakdown, currency, onClose }: {
  detail: CombinedDetailKey; breakdown: CombinedBreakdown; currency: string; onClose: () => void;
}) {
  const money = (v: number | null | undefined, sign = false) => (v == null ? '—' : formatCurrency(v, currency, sign));
  const { rows, sales, totals, periodStats } = breakdown;
  const [realizedWindow, setRealizedWindow] = useState<RealizedWindow>('all');
  const tabCell = (r: { tab: string }): React.ReactNode => <span className="text-xs text-zinc-500">{TAB_LABEL[r.tab] ?? r.tab}</span>;
  // The tabs behind a merged row that contribute to this panel's figure, with each
  // tab's amount on hover.
  const tabsCell = (r: ConsolidatedHolding, amount: (p: HoldingBreakdown) => number, sign = true, share = false): React.ReactNode => {
    const used = r.parts.filter(p => Math.abs(amount(p)) > 0.005);
    const parts = used.length ? used : r.parts;
    return (
      <span className="text-xs text-zinc-500" title={parts.map(p => `${TAB_LABEL[p.tab] ?? p.tab}: ${money(amount(p), sign)}`).join('\n')}>
        {parts.map(p => `${TAB_LABEL[p.tab] ?? p.tab}${share && parts.length > 1 ? ` ${((amount(p) / amount(r)) * 100).toFixed(0)}%` : ''}`).join(' · ')}
      </span>
    );
  };
  const merged = consolidateHoldings(rows);
  const nonCash = merged.filter(r => !r.isCash && Math.abs(r.shares) > 0);

  let title = '', summary: React.ReactNode = null, body: React.ReactNode = null;

  if (detail === 'value') {
    const list = merged.filter(r => Math.abs(r.value) > 0.005).sort((a, b) => b.value - a.value);
    const max = Math.max(0, ...list.map(r => r.value));
    const byTab = Object.entries(rows.reduce<Record<string, number>>((acc, r) => { acc[r.tab] = (acc[r.tab] ?? 0) + r.value; return acc; }, {}));
    title = 'Holdings by value';
    summary = <>{money(totals.totalValue)} across {list.filter(r => !r.isCash).length} holdings{list.some(r => r.isCash) ? ' and cash' : ''} · {byTab.map(([t, v]) => `${TAB_LABEL[t] ?? t} ${money(v)} (${((v / totals.totalValue) * 100).toFixed(0)}%)`).join(' · ')}</>;
    body = <Table rows={list} rowKey={r => r.id} columns={[
      { label: 'Asset', cell: r => (r.isCash ? 'Cash' : r.ticker) },
      { label: 'Held in', cell: r => tabsCell(r, p => p.value, false, true), secondary: true },
      { label: 'Shares', align: 'right', cell: r => (r.isCash ? '—' : r.shares.toLocaleString(undefined, { maximumFractionDigits: 4 })), className: 'font-mono', secondary: true },
      { label: 'Price', align: 'right', cell: r => money(r.price), className: 'font-mono', secondary: true },
      { label: 'Value', align: 'right', cell: r => money(r.value), className: 'font-mono font-semibold' },
      { label: 'Weight', align: 'right', cell: r => `${((r.value / totals.totalValue) * 100).toFixed(1)}%`, className: 'text-zinc-500' },
      { label: '', cell: r => <Bar v={r.value} max={max} share />, wide: true, secondary: true },
    ]} />;
  } else if (detail === 'total') {
    const list = merged.filter(r => !r.isCash)
      .map(r => ({ ...r, unrealized: r.value - r.cost, total: r.value - r.cost + r.realized }))
      .filter(r => Math.abs(r.shares) > 0 || Math.abs(r.realized) > 0.005)
      .sort((a, b) => b.total - a.total);
    const max = Math.max(0, ...list.map(r => Math.abs(r.total)));
    const total = totals.totalProfitLoss + periodStats.allTimeRealized;
    title = 'Total return by holding';
    summary = <>Gain on what you hold <span className={tone(totals.totalProfitLoss)}>{money(totals.totalProfitLoss, true)}</span> + profit on what you've sold <span className={tone(periodStats.allTimeRealized)}>{money(periodStats.allTimeRealized, true)}</span> = <span className={tone(total)}>{money(total, true)}</span> · excludes dividends, fees and tax</>;
    body = <Table rows={list} rowKey={r => r.id} columns={[
      { label: 'Asset', cell: r => r.ticker },
      { label: 'Tabs', cell: r => tabsCell(r, p => p.value - p.cost + p.realized), secondary: true },
      { label: 'Unrealized', align: 'right', cell: r => <span className={clsx('font-mono', tone(r.unrealized))}>{money(r.unrealized, true)}</span>, secondary: true },
      { label: 'Realized', align: 'right', cell: r => <span className={clsx('font-mono', tone(r.realized))}>{money(r.realized, true)}</span>, secondary: true },
      { label: 'Total', align: 'right', cell: r => <span className={clsx('font-mono font-semibold', tone(r.total))}>{money(r.total, true)}</span> },
      { label: '', cell: r => <Bar v={r.total} max={max} />, wide: true, secondary: true },
    ]} />;
  } else if (detail === 'return') {
    const list = nonCash.map(r => ({ ...r, pl: r.value - r.cost })).sort((a, b) => b.pl - a.pl);
    const max = Math.max(0, ...list.map(r => Math.abs(r.pl)));
    const up = list.filter(r => r.pl > 0.005).length, down = list.filter(r => r.pl < -0.005).length;
    title = 'Unrealized return by holding';
    summary = <>Current value minus what you paid for the shares you hold: <span className={tone(totals.totalProfitLoss)}>{money(totals.totalProfitLoss, true)} ({pct(totals.totalProfitLossPercent)})</span> on {money(totals.totalCost)} · {up} up, {down} down</>;
    body = <Table rows={list} rowKey={r => r.id} columns={[
      { label: 'Asset', cell: r => r.ticker },
      { label: 'Tabs', cell: r => tabsCell(r, p => p.value - p.cost), secondary: true },
      { label: 'Cost', align: 'right', cell: r => money(r.cost), className: 'font-mono text-zinc-500', secondary: true },
      { label: 'Value', align: 'right', cell: r => money(r.value), className: 'font-mono', secondary: true },
      { label: 'Return', align: 'right', cell: r => <span className={clsx('font-mono font-semibold', tone(r.pl))}>{money(r.pl, true)}</span> },
      { label: '%', align: 'right', cell: r => <span className={tone(r.pl)}>{pct(r.cost > 0 ? (r.pl / r.cost) * 100 : null)}</span> },
      { label: '', cell: r => <Bar v={r.pl} max={max} />, wide: true, secondary: true },
    ]} />;
  } else if (detail === 'realized') {
    const windows = realizedByWindow(sales);
    const shown = sales.filter(sale => inRealizedWindow(sale.date, realizedWindow));
    const w = windows[realizedWindow];
    const wins = shown.filter(x => x.gain > 0.005).length, losses = shown.filter(x => x.gain < -0.005).length;
    const WINDOW_LABEL: Record<RealizedWindow, string> = { ytd: 'Year to date', oneYear: 'Last 12 months', all: 'All time' };
    title = 'Realized return';
    summary = (
      <div className="space-y-2">
        <div className="grid grid-cols-3 gap-2">
          {(['ytd', 'oneYear', 'all'] as RealizedWindow[]).map(k => (
            <button key={k} onClick={() => setRealizedWindow(k)} aria-pressed={realizedWindow === k}
              className={clsx('rounded-xl border px-3 py-2 text-left transition-colors', realizedWindow === k ? 'border-indigo-300 bg-indigo-50/60 dark:border-indigo-700 dark:bg-indigo-950/30' : 'border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800/50')}>
              <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-400">{WINDOW_LABEL[k]}</div>
              <div className={clsx('font-mono text-sm font-semibold', tone(windows[k].gain))}>{money(windows[k].gain, true)}</div>
              <div className={clsx('text-[11px]', tone(windows[k].gain))}>{pct(windows[k].percent)} <span className="text-zinc-400">· {windows[k].count} sale{windows[k].count === 1 ? '' : 's'}</span></div>
            </button>
          ))}
        </div>
        <div>{WINDOW_LABEL[realizedWindow]}: {w.count} sale{w.count === 1 ? '' : 's'} · {wins} at a gain, {losses} at a loss · {pct(w.percent)} on {money(w.cost)} of cost · gains use the oldest shares first (FIFO)</div>
      </div>
    );
    body = shown.length === 0 ? <p className="px-4 py-8 text-center text-sm text-zinc-500">No sales in this period.</p> : <Table rows={shown} rowKey={s => `${s.holdingId}-${s.date}-${s.shares}`} columns={[
      { label: 'Asset', cell: s => s.ticker },
      { label: 'Tab', cell: r => tabCell(r), secondary: true },
      { label: 'Broker', cell: s => s.broker ? <span className="text-zinc-600 dark:text-zinc-300">{s.broker}</span> : <span className="text-zinc-400">—</span>, secondary: true },
      { label: 'Sold', cell: s => <span className="text-zinc-500">{day(s.date)}</span> },
      { label: 'Shares', align: 'right', cell: s => s.shares.toLocaleString(undefined, { maximumFractionDigits: 4 }), className: 'font-mono', secondary: true },
      { label: 'Proceeds', align: 'right', cell: s => money(s.proceeds), className: 'font-mono', secondary: true },
      { label: 'Cost', align: 'right', cell: s => money(s.cost), className: 'font-mono text-zinc-500', secondary: true },
      { label: 'Gain', align: 'right', cell: s => <span className={clsx('font-mono font-semibold', tone(s.gain))}>{money(s.gain, true)}</span> },
      { label: '%', align: 'right', secondary: true, cell: s => <span className={tone(s.gain)}>{pct(s.cost > 0 ? (s.gain / s.cost) * 100 : null)}</span> },
    ]} />;
  } else if (detail === 'day') {
    const list = nonCash.filter(r => Math.abs(r.dayChange) > 0.005).sort((a, b) => b.dayChange - a.dayChange);
    const max = Math.max(0, ...list.map(r => Math.abs(r.dayChange)));
    const up = list.filter(r => r.dayChange > 0).length, down = list.filter(r => r.dayChange < 0).length;
    title = "Today's movers";
    summary = <><span className={tone(totals.totalDayChange)}>{money(totals.totalDayChange, true)} ({pct(totals.totalDayChangePercent)})</span> today · {up} up, {down} down{nonCash.length > list.length ? ` · ${nonCash.length - list.length} unchanged` : ''}</>;
    body = list.length === 0 ? <p className="px-4 py-8 text-center text-sm text-zinc-500">Nothing has moved yet today.</p> : <Table rows={list} rowKey={r => r.id} columns={[
      { label: 'Asset', cell: r => r.ticker },
      { label: 'Tabs', cell: r => tabsCell(r, p => p.dayChange), secondary: true },
      { label: 'Price', align: 'right', cell: r => money(r.price), className: 'font-mono', secondary: true },
      { label: 'Change', align: 'right', cell: r => <span className={clsx('font-mono font-semibold', tone(r.dayChange))}>{money(r.dayChange, true)}</span> },
      { label: '%', align: 'right', cell: r => { const prev = r.value - r.dayChange; return <span className={tone(r.dayChange)}>{pct(prev > 0 ? (r.dayChange / prev) * 100 : null)}</span>; } },
      { label: '', cell: r => <Bar v={r.dayChange} max={max} />, wide: true, secondary: true },
    ]} />;
  } else {
    const k = detail;
    const p = periodStats[k];
    const list = merged.filter(r => !r.isCash).map(r => ({ ...r, part: r.periods[k], total: r.periods[k].realized + r.periods[k].unrealized }))
      .filter(r => Math.abs(r.total) > 0.005 || r.part.costBasis > 0.005).sort((a, b) => b.total - a.total);
    const max = Math.max(0, ...list.map(r => Math.abs(r.total)));
    title = `Total gain · ${PERIOD_LABEL[k]}`;
    summary = <><span className={tone(p.total)}>{money(p.total, true)} ({pct(p.percent)})</span> = realized <span className={tone(p.realized)}>{money(p.realized, true)}</span> from sales in the period + unrealized <span className={tone(p.unrealized)}>{money(p.unrealized, true)}</span> on shares bought in the period</>;
    body = list.length === 0 ? <p className="px-4 py-8 text-center text-sm text-zinc-500">No buys or sales in this period.</p> : <Table rows={list} rowKey={r => r.id} columns={[
      { label: 'Asset', cell: r => r.ticker },
      { label: 'Tabs', cell: r => tabsCell(r, p => p.periods[k].realized + p.periods[k].unrealized), secondary: true },
      { label: 'Realized', align: 'right', secondary: true, cell: r => <span className={clsx('font-mono', tone(r.part.realized))}>{Math.abs(r.part.realized) > 0.005 ? money(r.part.realized, true) : '—'}</span> },
      { label: 'Unrealized', align: 'right', secondary: true, cell: r => <span className={clsx('font-mono', tone(r.part.unrealized))}>{Math.abs(r.part.unrealized) > 0.005 ? money(r.part.unrealized, true) : '—'}</span> },
      { label: 'Total', align: 'right', cell: r => <span className={clsx('font-mono font-semibold', tone(r.total))}>{money(r.total, true)}</span> },
      { label: '%', align: 'right', cell: r => <span className={tone(r.total)}>{pct(r.part.costBasis > 0 ? (r.total / r.part.costBasis) * 100 : null)}</span> },
      { label: '', cell: r => <Bar v={r.total} max={max} />, wide: true, secondary: true },
    ]} />;
  }

  return (
    <div className="border-t border-zinc-200 dark:border-zinc-800">
      <div className="flex items-start justify-between gap-3 px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{title} <span className="font-normal text-zinc-400">· all portfolio tabs, {currency}</span></h3>
          <div className="text-xs text-zinc-500 mt-0.5">{summary}</div>
        </div>
        <button onClick={onClose} className="p-1.5 text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 rounded-lg shrink-0" aria-label="Hide details"><X className="w-4 h-4" /></button>
      </div>
      <div className="max-h-[60vh] overflow-y-auto">{body}</div>
    </div>
  );
}

// A summary card that opens (and, when open, highlights) its detail panel.
export function SummaryCardButton({ active, onClick, label, className, children }: {
  active: boolean; onClick: () => void; label: string; className?: string; children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={`${label}: ${active ? 'hide' : 'show'} details`}
      className={clsx(
        'group text-left rounded-lg -m-2 p-2 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500',
        active ? 'bg-indigo-50 ring-1 ring-indigo-300 dark:bg-indigo-950/40 dark:ring-indigo-800' : 'hover:bg-zinc-50 dark:hover:bg-zinc-800/60',
        className
      )}
    >
      {children}
      <span className={clsx('mt-0.5 block text-[10px] font-medium', active ? 'text-indigo-600' : 'text-indigo-500 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100')}>
        {active ? 'Hide details' : 'Details'}
      </span>
    </button>
  );
}
