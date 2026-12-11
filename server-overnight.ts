// Yahoo quotes that include the US overnight session (9 pm - 4 am New York time).
// Yahoo only gives overnight prices when asked (overnightPrice=true). It then answers
// marketState 'OVERNIGHT' with overnightMarketPrice, but leaves the after-hours price
// out, so symbols with no overnight trade yet are fetched again the normal way.

import { isUsOvernight } from './server-market-clock';

const seconds = (t: any) => (t instanceof Date ? t.getTime() / 1000 : Number(t));

// An overnight price from this session: one older than the last regular close is left
// over from an earlier night.
function hasOvernightPrice(q: any): boolean {
  return q?.marketState === 'OVERNIGHT' && q.overnightMarketPrice > 0
    && seconds(q.overnightMarketTime) > seconds(q.regularMarketTime);
}

// Same result as yahooFinance.quote(symbols, {}, { validateResult: false }), always as a
// list. marketState is 'OVERNIGHT' only on quotes that carry a current overnight price.
export async function quotesWithOvernight(yahooFinance: any, symbols: string[], now = new Date()): Promise<any[]> {
  const plain = async (syms: string[]): Promise<any[]> => {
    const r = await yahooFinance.quote(syms, {}, { validateResult: false });
    return (Array.isArray(r) ? r : [r]).filter(Boolean);
  };
  if (!isUsOvernight(now)) return plain(symbols);

  // yahoo-finance2 doesn't know the option, hence validateOptions: false.
  const r = await yahooFinance.quote(symbols, { overnightPrice: true }, { validateResult: false, validateOptions: false });
  const list: any[] = (Array.isArray(r) ? r : [r]).filter(Boolean);
  const quiet = list.filter(q => q.symbol && !hasOvernightPrice(q) && (q.marketState === 'OVERNIGHT' || q.hasPrePostMarketData));
  if (!quiet.length) return list;
  const refetched = new Map((await plain(quiet.map(q => q.symbol))).map(q => [q.symbol, q]));
  return list.map(q => refetched.get(q.symbol) ?? q);
}
