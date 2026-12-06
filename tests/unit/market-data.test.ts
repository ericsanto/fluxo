import { afterEach, describe, expect, it, vi } from "vitest";
import { getB3Quotes } from "@/modules/investments/market-data";

afterEach(() => {
  delete process.env.BRAPI_API_KEY;
  vi.restoreAllMocks();
});

function quoteResponse(ticker: string, price: number) {
  return new Response(JSON.stringify({
    results: [{
      requestedSymbol: ticker,
      symbol: ticker,
      data: {
        shortName: "Empresa teste",
        currency: "BRL",
        regularMarketPrice: price,
        regularMarketChangePercent: 1.25,
        regularMarketTime: "2026-11-28T20:10:00.000Z",
      },
    }],
  }), { status: 200, headers: { "content-type": "application/json" } });
}

describe("B3 market data", () => {
  it("uses the public trial tickers without a key and marks the others unavailable", async () => {
    const request = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      void input;
      void init;
      return quoteResponse("PETR4", 42.37);
    });
    const result = await getB3Quotes(["petr4", "BBAS3", "PETR4"], request as typeof fetch);

    expect(request).toHaveBeenCalledOnce();
    expect(String(request.mock.calls[0][0])).toContain("symbols=PETR4");
    expect(result.quotes.PETR4).toMatchObject({ price: 4_237, changePercent: 1.25, source: "brapi" });
    expect(result.unavailable).toEqual(["BBAS3"]);
    expect(result.providerConfigured).toBe(false);
  });

  it("authenticates configured requests and isolates provider failures", async () => {
    process.env.BRAPI_API_KEY = "secret-token";
    const request = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const ticker = new URL(String(input)).searchParams.get("symbols")!;
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer secret-token");
      return ticker === "VALE3" ? quoteResponse(ticker, 68.1) : new Response("error", { status: 503 });
    });

    const result = await getB3Quotes(["VALE3", "BBAS3"], request as typeof fetch);
    expect(result.quotes.VALE3.price).toBe(6_810);
    expect(result.unavailable).toEqual(["BBAS3"]);
    expect(result.providerConfigured).toBe(true);
  });

  it("serializes concurrent page loads and caches quotes and unknown symbols", async () => {
    process.env.BRAPI_API_KEY = "secret-token";
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    let inFlight = 0;
    let maxConcurrent = 0;
    const request = vi.fn(async (input: URL | RequestInfo) => {
      const ticker = new URL(String(input)).searchParams.get("symbols")!;
      inFlight++;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await Promise.resolve();
      inFlight--;
      return ticker === "MDIA3F" ? quoteResponse(ticker, 16.5) : new Response(null, { status: 404 });
    });

    const [first, second] = await Promise.all([
      getB3Quotes(["MDIA3F", "ITUBA4F"], request),
      getB3Quotes(["ITUBA4F", "MDIA3F"], request),
    ]);
    expect(maxConcurrent).toBe(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(first.quotes.MDIA3F).toMatchObject({ ticker: "MDIA3F", price: 1_650 });
    expect(first.unavailable).toEqual(["ITUBA4F"]);
    expect(second).toEqual(first);

    expect(await getB3Quotes(["MDIA3F", "ITUBA4F"], request)).toEqual(first);
    expect(request).toHaveBeenCalledTimes(2);

    now.mockReturnValue(1_000 + 15 * 60_000);
    await getB3Quotes(["MDIA3F", "ITUBA4F"], request);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("honors Retry-After across all tickers while continuing to serve cached quotes", async () => {
    process.env.BRAPI_API_KEY = "secret-token";
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const request = vi.fn()
      .mockResolvedValueOnce(quoteResponse("VALE3", 68.1))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "10" } }))
      .mockResolvedValueOnce(quoteResponse("BBAS3", 15.33));

    await getB3Quotes(["VALE3"], request);
    const limited = await getB3Quotes(["BBAS3", "MDIA3F", "VALE3"], request);
    expect(limited.unavailable).toEqual(["BBAS3", "MDIA3F"]);
    expect(limited.quotes.VALE3.price).toBe(6_810);
    expect(request).toHaveBeenCalledTimes(2);

    now.mockReturnValue(10_999);
    expect((await getB3Quotes(["BBAS3"], request)).unavailable).toEqual(["BBAS3"]);
    expect(request).toHaveBeenCalledTimes(2);

    now.mockReturnValue(11_000);
    expect((await getB3Quotes(["BBAS3"], request)).quotes.BBAS3.price).toBe(1_533);
    expect(request).toHaveBeenCalledTimes(3);
  });
});
