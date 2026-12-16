// The close that today's change is measured from. Before the open, Yahoo's
// regularMarketPrice is still the last session's close and its
// regularMarketPreviousClose the one before that, so measuring a pre-market price
// from the latter would add the last session's whole move to today's.
export const dayChangeBase = (quote: any): number | undefined =>
  (quote?.marketState === 'PRE' || quote?.marketState === 'OVERNIGHT') && quote.regularMarketPrice
    ? quote.regularMarketPrice
    : quote?.regularMarketPreviousClose;
