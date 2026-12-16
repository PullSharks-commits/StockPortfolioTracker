// Today's move in percent: the latest price (pre-market, after-hours and overnight
// included) against the last close. Yahoo's own changePercent covers regular hours
// only, so it is just the fallback. Null without a quote.
export const dayMove = (q: any): number | null =>
  q?.price != null && q.previousClose > 0 ? (q.price / q.previousClose - 1) * 100 : q?.changePercent ?? null;
