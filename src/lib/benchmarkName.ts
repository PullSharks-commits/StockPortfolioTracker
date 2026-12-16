const NAMES: Record<string, string> = {
  '^GSPC': 'S&P 500',
  '^IXIC': 'Nasdaq',
  '^NDX': 'Nasdaq 100',
  '^RUT': 'Russell 2000',
  '^DJI': 'Dow Jones',
  '^AXJO': 'ASX 200',
  '^AORD': 'All Ordinaries',
  'BTC-USD': 'Bitcoin',
  'ETH-USD': 'Ethereum',
};

// A readable name for a tab's benchmark symbol; tickers like SPY stay as they are.
export const benchmarkName = (ticker: string) => NAMES[ticker] ?? ticker;

// An index or ETF's current level, in its own units (no currency sign).
export const formatLevel = (level: number) =>
  level.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
