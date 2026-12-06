import "server-only";
import { z } from "zod";
import { logger } from "@/lib/logger";

const FREE_TICKERS = new Set(["PETR4", "MGLU3", "VALE3", "ITUB4"]);
const TICKER_PATTERN = /^[A-Z0-9]{4,12}$/;
const QUOTE_TTL_MS = 15 * 60_000;
const MAX_CACHED_QUOTES = 1_000;
const DEFAULT_RETRY_DELAY_MS = 60_000;

const quoteResponseSchema = z.object({
  results: z.array(z.object({
    requestedSymbol: z.string(),
    symbol: z.string(),
    data: z.object({
      shortName: z.string().optional(),
      currency: z.string(),
      regularMarketPrice: z.number().nonnegative(),
      regularMarketChangePercent: z.number().optional(),
      regularMarketTime: z.iso.datetime({ offset: true }),
    }),
  })),
  requestedAt: z.string().optional(),
});

export type MarketQuote = {
  ticker: string;
  name: string;
  price: number;
  changePercent: number | null;
  quotedAt: string;
  source: "brapi";
};

export type MarketQuotesResult = {
  quotes: Record<string, MarketQuote>;
  unavailable: string[];
  providerConfigured: boolean;
};

type FetchLike = typeof fetch;

async function requestQuote(ticker: string, apiKey: string | undefined, request: FetchLike) {
  const url = new URL("https://brapi.dev/api/v2/stocks/quote");
  url.searchParams.set("symbols", ticker);
  return request(url, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
    // Toda atualização passa pela fila, inclusive quando o cache expira.
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
  });
}

async function readQuote(ticker: string, response: Response): Promise<MarketQuote> {
  const payload = quoteResponseSchema.parse(await response.json());
  const result = payload.results.find((item) => item.requestedSymbol.toUpperCase() === ticker);
  if (!result) throw new Error("brapi não retornou a cotação solicitada");
  return {
    ticker: result.symbol.toUpperCase(),
    name: result.data.shortName ?? result.symbol,
    price: Math.round(result.data.regularMarketPrice * 100),
    changePercent: result.data.regularMarketChangePercent ?? null,
    quotedAt: result.data.regularMarketTime,
    source: "brapi",
  };
}

function retryDelayMs(header: string | null) {
  if (!header) return DEFAULT_RETRY_DELAY_MS;
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : DEFAULT_RETRY_DELAY_MS;
}

function createQuoteLoader(request: FetchLike, apiKey: string | undefined) {
  const cache = new Map<string, { quote: MarketQuote | null; expiresAt: number }>();
  const pending = new Map<string, Promise<MarketQuote | null>>();
  let queue: Promise<MarketQuote | null> = Promise.resolve(null);
  let retryAt = 0;

  async function load(ticker: string): Promise<MarketQuote | null> {
    if (Date.now() < retryAt) return null;
    try {
      const response = await requestQuote(ticker, apiKey, request);
      if (!response.ok) await response.body?.cancel();
      if (response.status === 429) {
        const retryInMs = retryDelayMs(response.headers.get("Retry-After"));
        retryAt = Date.now() + retryInMs;
        logger.warn("market_quote_rate_limited", { provider: "brapi", ticker, retryInMs });
        return null;
      }
      if (!response.ok && response.status !== 404) {
        throw new Error(`brapi respondeu HTTP ${response.status}`);
      }

      const quote = response.status === 404 ? null : await readQuote(ticker, response);
      if (cache.size >= MAX_CACHED_QUOTES) {
        const oldest = cache.keys().next();
        if (!oldest.done) cache.delete(oldest.value);
      }
      cache.set(ticker, { quote, expiresAt: Date.now() + QUOTE_TTL_MS });
      return quote;
    } catch (err) {
      logger.warn("market_quote_failed", { provider: "brapi", ticker, err });
      return null;
    }
  }

  return (ticker: string): Promise<MarketQuote | null> => {
    const cached = cache.get(ticker);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.quote);
    cache.delete(ticker);

    const existing = pending.get(ticker);
    if (existing) return existing;
    // O plano gratuito aceita só uma chamada simultânea, mesmo entre acessos à carteira.
    queue = queue.then(() => load(ticker)).finally(() => pending.delete(ticker));
    pending.set(ticker, queue);
    return queue;
  };
}

const quoteLoaders = new WeakMap<FetchLike, { apiKey: string | undefined; load: ReturnType<typeof createQuoteLoader> }>();

/** Consulta preços de ativos negociados na B3 sem deixar uma falha externa derrubar a carteira. */
export async function getB3Quotes(tickers: string[], request: FetchLike = fetch): Promise<MarketQuotesResult> {
  const apiKey = process.env.BRAPI_API_KEY?.trim() || undefined;
  let loader = quoteLoaders.get(request);
  if (!loader || loader.apiKey !== apiKey) {
    loader = { apiKey, load: createQuoteLoader(request, apiKey) };
    quoteLoaders.set(request, loader);
  }
  const normalized = [...new Set(tickers.map((ticker) => ticker.trim().toUpperCase()).filter((ticker) => TICKER_PATTERN.test(ticker)))];
  const allowed = apiKey ? normalized : normalized.filter((ticker) => FREE_TICKERS.has(ticker));
  const unavailable = apiKey ? [] : normalized.filter((ticker) => !FREE_TICKERS.has(ticker));
  const results = await Promise.all(allowed.map(loader.load));
  const quotes: Record<string, MarketQuote> = {};

  results.forEach((quote, index) => {
    const ticker = allowed[index];
    if (quote) quotes[ticker] = quote;
    else unavailable.push(ticker);
  });

  return { quotes, unavailable, providerConfigured: !!apiKey };
}
