/**
 * Fetches the WORLD gold price — today's spot price and yearly prices for the last
 * 5 years (plus the current year to date) — per gram in USD and IDR, and writes
 * data/world-gold-spot-prices.json (for the junifa-gold price graph).
 *
 * All sources are free and need no API key:
 *   - Today's spot XAU/USD: gold-api.com
 *   - Daily history:        Yahoo Finance chart data for GC=F (COMEX gold futures,
 *                           front month). Yahoo has no spot gold ticker; the futures
 *                           price tracks spot closely but is not identical.
 *   - USD → IDR:            Frankfurter (European Central Bank reference rates)
 *
 * Usage: npm run scrape:spot
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "../data");
const OUTPUT_PATH = path.join(DATA_DIR, "world-gold-spot-prices.json");

const USER_AGENT = "GoldBuybackPricesBot/1.0";
const REQUEST_TIMEOUT_MS = 20_000;
const DELAY_BETWEEN_REQUESTS_MS = 1_000;

const GRAMS_PER_TROY_OUNCE = 31.1034768;
/** Full years before the current one; the current year is added as year-to-date. */
const YEARS_BACK = 5;

const SPOT_URL = "https://api.gold-api.com/price/XAU";
// 10y so the oldest wanted year is complete (5y starts mid-year).
const HISTORY_URL = "https://query1.finance.yahoo.com/v8/finance/chart/GC%3DF?range=10y&interval=1d";
const FX_BASE_URL = "https://api.frankfurter.app";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const spotSchema = z.object({
  price: z.number().positive(),
  currency: z.literal("USD"),
  updatedAt: z.string(),
});

const historySchema = z.object({
  chart: z.object({
    result: z.array(z.object({
      meta: z.object({ currency: z.literal("USD"), symbol: z.string() }),
      timestamp: z.array(z.number()),
      indicators: z.object({ quote: z.array(z.object({ close: z.array(z.number().nullable()) })).min(1) }),
    })).min(1),
  }),
});

const fxLatestSchema = z.object({ date: z.string(), rates: z.object({ IDR: z.number().positive() }) });
const fxRangeSchema = z.object({ rates: z.record(z.string(), z.object({ IDR: z.number().positive() })) });

const pricePairSchema = z.object({ usd: z.number().positive(), idr: z.number().positive() });

const sourceRefSchema = z.object({ name: z.string(), url: z.string().url(), description: z.string() });
/** Where an object's numbers come from: the gold price and the USD→IDR rate. */
const dataSourceSchema = z.object({ price: sourceRefSchema, exchangeRate: sourceRefSchema });

const outputSchema = z.object({
  generatedAt: z.string(),
  unit: z.literal("gram"),
  gramsPerTroyOunce: z.number(),
  current: z.object({
    pricePerGram: pricePairSchema,
    pricePerOunceUsd: z.number().positive(),
    usdToIdr: z.number().positive(),
    exchangeRateDate: z.string(),
    sourceUpdatedAt: z.string(),
    dataSource: dataSourceSchema,
  }),
  yearly: z.array(z.object({
    year: z.number().int(),
    isYearToDate: z.boolean(),
    /** Last trading day of the year (or latest day for the current year). */
    closeDate: z.string(),
    closePerGram: pricePairSchema,
    averagePerGram: pricePairSchema,
    highPerGram: pricePairSchema,
    lowPerGram: pricePairSchema,
    tradingDays: z.number().int().positive(),
    dataSource: dataSourceSchema,
  })),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} dari ${url}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

/** USD per ounce → { usd per gram (cents), idr per gram (whole rupiah) }. */
function perGram(usdPerOunce: number, usdToIdr: number) {
  const usd = usdPerOunce / GRAMS_PER_TROY_OUNCE;
  return { usd: Math.round(usd * 100) / 100, idr: Math.round(usd * usdToIdr) };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  await mkdir(DATA_DIR, { recursive: true });
  const currentYear = new Date().getUTCFullYear();
  const firstYear = currentYear - YEARS_BACK;

  const spot = spotSchema.parse(await fetchJson(SPOT_URL));
  await sleep(DELAY_BETWEEN_REQUESTS_MS);
  const fxLatest = fxLatestSchema.parse(await fetchJson(`${FX_BASE_URL}/latest?from=USD&to=IDR`));
  await sleep(DELAY_BETWEEN_REQUESTS_MS);
  const history = historySchema.parse(await fetchJson(HISTORY_URL)).chart.result[0];
  await sleep(DELAY_BETWEEN_REQUESTS_MS);
  // A few days before Jan 1 so the first trading day has a prior rate to fall back on.
  const fxRange = fxRangeSchema.parse(
    await fetchJson(`${FX_BASE_URL}/${firstYear - 1}-12-20..${isoDate(new Date())}?from=USD&to=IDR`),
  );

  // ECB publishes no rate on weekends/holidays: use the most recent earlier rate.
  const fxDates = Object.keys(fxRange.rates).sort();
  const rateOn = (date: string): number => {
    let lo = 0, hi = fxDates.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fxDates[mid] <= date) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found === -1 ? fxLatest.rates.IDR : fxRange.rates[fxDates[found]].IDR;
  };

  // Daily closes grouped by year.
  type Day = { date: string; usdPerOunce: number; usdToIdr: number };
  const byYear = new Map<number, Day[]>();
  const closes = history.indicators.quote[0].close;
  history.timestamp.forEach((ts, i) => {
    const close = closes[i];
    if (close === null || !(close > 0)) return;
    const date = isoDate(new Date(ts * 1000));
    const year = Number(date.slice(0, 4));
    if (year < firstYear || year > currentYear) return;
    const days = byYear.get(year) ?? [];
    days.push({ date, usdPerOunce: close, usdToIdr: rateOn(date) });
    byYear.set(year, days);
  });

  const exchangeRateSource = {
    name: "Frankfurter",
    url: `${FX_BASE_URL}/${firstYear - 1}-12-20..${isoDate(new Date())}?from=USD&to=IDR`,
    description: "Kurs referensi ECB USD→IDR; hari tanpa kurs memakai kurs hari kerja sebelumnya",
  };
  const historySource = {
    price: {
      name: "Yahoo Finance",
      url: HISTORY_URL,
      description: `${history.meta.symbol} — harga penutupan harian futures emas COMEX (USD/troy ounce)`,
    },
    exchangeRate: exchangeRateSource,
  };

  const yearly = [...byYear.entries()].sort(([a], [b]) => a - b).map(([year, days]) => {
    days.sort((a, b) => a.date.localeCompare(b.date));
    // Each day in its own rate, so the IDR stats reflect what gold cost in rupiah that day.
    const usd = days.map((d) => d.usdPerOunce / GRAMS_PER_TROY_OUNCE);
    const idr = days.map((d) => (d.usdPerOunce / GRAMS_PER_TROY_OUNCE) * d.usdToIdr);
    const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
    const pair = (u: number, r: number) => ({ usd: Math.round(u * 100) / 100, idr: Math.round(r) });
    const last = days[days.length - 1];
    return {
      year,
      isYearToDate: year === currentYear,
      closeDate: last.date,
      closePerGram: perGram(last.usdPerOunce, last.usdToIdr),
      averagePerGram: pair(avg(usd), avg(idr)),
      highPerGram: pair(Math.max(...usd), Math.max(...idr)),
      lowPerGram: pair(Math.min(...usd), Math.min(...idr)),
      tradingDays: days.length,
      dataSource: historySource,
    };
  });

  const missing = Array.from({ length: YEARS_BACK + 1 }, (_, i) => firstYear + i).filter((y) => !byYear.has(y));
  if (missing.length > 0) throw new Error(`Data historis tidak ada untuk tahun: ${missing.join(", ")}`);

  const output = outputSchema.parse({
    generatedAt: new Date().toISOString(),
    unit: "gram",
    gramsPerTroyOunce: GRAMS_PER_TROY_OUNCE,
    current: {
      pricePerGram: perGram(spot.price, fxLatest.rates.IDR),
      pricePerOunceUsd: spot.price,
      usdToIdr: fxLatest.rates.IDR,
      exchangeRateDate: fxLatest.date,
      sourceUpdatedAt: spot.updatedAt,
      dataSource: {
        price: { name: "gold-api.com", url: SPOT_URL, description: "Harga spot emas XAU/USD per troy ounce" },
        exchangeRate: {
          name: "Frankfurter",
          url: `${FX_BASE_URL}/latest?from=USD&to=IDR`,
          description: `Kurs referensi ECB USD→IDR tanggal ${fxLatest.date}`,
        },
      },
    },
    yearly,
  });

  await writeFile(OUTPUT_PATH, JSON.stringify(output, null, 2) + "\n", "utf-8");
  const c = output.current.pricePerGram;
  console.log(`Hari ini: $${c.usd}/gram ≈ Rp${c.idr.toLocaleString("id-ID")}/gram`);
  for (const y of output.yearly) {
    console.log(`${y.year}${y.isYearToDate ? " (YTD)" : ""}: tutup $${y.closePerGram.usd}/gram ≈ Rp${y.closePerGram.idr.toLocaleString("id-ID")}/gram`);
  }
  console.log(`Tersimpan di ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error("Scrape harga spot gagal:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
