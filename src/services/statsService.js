import moment from "moment";
import axios from "axios";
import {
    calculateEMA, calculateAverageVolume, calculateAverageValueVolume,
    calculateAverageClose, calculate52WeekHighLow
} from "../utils/index.js";
import dbWrapper from '../utils/dbWrapper.js';
import universe from '../index/universe.json' with { type: 'json' };
import { invalidateStatsCache } from '../utils/scans.js';

let syncStatsPromise = null;

const getIstDateStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const fetchCandlesWithRetry = async (url, headers, retries = 3) => {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await axios.get(url, { headers, timeout: 15000 });
        } catch (err) {
            if (err?.response?.status === 429 && attempt < retries) {
                const waitMs = 1000 * Math.pow(2, attempt);
                await new Promise((r) => setTimeout(r, waitMs));
                continue;
            }
            throw err;
        }
    }
};

export const sync52WeekStats = async (force = false) => {
    if (syncStatsPromise) return syncStatsPromise;

    syncStatsPromise = (async () => {
        const stocks = universe;
        if (!Array.isArray(stocks) || stocks.length === 0) {
            throw new Error("Invalid or empty stocks input");
        }

        const endDate = getIstDateStr();
        const startDate = moment(endDate).subtract(1, "years").format("YYYY-MM-DD");
        const headers = { Accept: "application/json" };

        // Probe the latest completed daily candle date from the first liquid script
        let latestCandleDate = null;
        for (const probe of stocks.slice(0, 5)) {
            try {
                const url = `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(probe.instrument_key)}/days/1/${endDate}/${moment(endDate).subtract(14, "days").format("YYYY-MM-DD")}`;
                const res = await fetchCandlesWithRetry(url, headers, 2);
                const candles = res?.data?.data?.candles || [];
                if (candles.length > 0) {
                    latestCandleDate = String(candles[0][0]).split("T")[0];
                    break;
                }
            } catch {
                // try next probe
            }
        }

        // Check existing stats_52w so we only sync missing or stale scripts
        const existingStats = await dbWrapper.getAllInstrument52WeekStats();
        const syncedDateByKey = new Map();
        if (Array.isArray(existingStats)) {
            for (const doc of existingStats) {
                const ik = doc.instrumentKey || doc.instrument_key;
                if (ik && doc.lastSyncDate) {
                    syncedDateByKey.set(ik, String(doc.lastSyncDate).split("T")[0]);
                }
            }
        }

        const targetDate = latestCandleDate || endDate;
        const stocksToSync = force
            ? stocks
            : stocks.filter((s) => {
                const last = syncedDateByKey.get(s.instrument_key);
                return !last || last < targetDate;
            });

        if (stocksToSync.length === 0) {
            console.log(`✅ 52-week stats already up-to-date for ${targetDate} (${stocks.length} scripts).`);
            return { synced: 0, skipped: stocks.length, targetDate };
        }

        console.log(`Starting 52-week stats sync for ${stocksToSync.length}/${stocks.length} stale/missing scripts (target candle date: ${targetDate})...`);

        const batchSize = 8;
        let syncedCount = 0;

        for (let i = 0; i < stocksToSync.length; i += batchSize) {
            const batch = stocksToSync.slice(i, i + batchSize);
            await Promise.all(batch.map(async (instrument) => {
                try {
                    const instrumentKeyEncoded = encodeURIComponent(instrument.instrument_key);
                    const url = `https://api.upstox.com/v3/historical-candle/${instrumentKeyEncoded}/days/1/${endDate}/${startDate}`;
                    const response = await fetchCandlesWithRetry(url, headers, 3);
                    const candles = response.data?.data?.candles || [];
                    if (candles.length === 0) return;

                    const candleDate = String(candles[0][0]).split("T")[0];
                    const { high, low } = calculate52WeekHighLow(candles);
                    const avgValueVolume21d = calculateAverageValueVolume(candles, 21);

                    // Candles are Newest -> Oldest.
                    const ema10 = calculateEMA(candles.slice(0, 10), 10);
                    const ema21 = calculateEMA(candles.slice(0, 21), 21);
                    const ema50 = calculateEMA(candles.slice(0, 50), 50);

                    const avgVolume21d = calculateAverageVolume(candles, 21);
                    const avgVolume1w = calculateAverageVolume(candles, 5);

                    const candlesLength = candles.length;
                    const minVolume3d = Math.min(...candles.slice(0, 3).map(c => c[5]));
                    const minVolume5d = Math.min(...candles.slice(0, 5).map(c => c[5]));
                    const minLow5d = Math.min(...candles.slice(0, 5).map(c => c[3]));

                    const closePrev1 = candlesLength > 1 ? candles[1][4] : null;
                    const closePrev2 = candlesLength > 2 ? candles[2][4] : null;

                    const avgClose7d = candlesLength >= 7 ? calculateAverageClose(candles.slice(0, 7)) : null;
                    const avgClose21d = candlesLength >= 21 ? calculateAverageClose(candles.slice(0, 21)) : null;
                    const avgClose65d = candlesLength >= 65 ? calculateAverageClose(candles.slice(0, 65)) : null;
                    const trendIntensity = (avgClose7d !== null && avgClose65d !== null && avgClose65d !== 0)
                        ? avgClose7d / avgClose65d
                        : null;
                    const avgClose126d = candlesLength >= 126 ? calculateAverageClose(candles.slice(0, 126)) : 0;
                    const avgClose200d = candlesLength >= 200 ? calculateAverageClose(candles.slice(0, 200)) : 0;
                    const lastPrice = candles[0][4];
                    const prevClose = candlesLength > 1 ? candles[1][4] : null;

                    const priceChange = (prevClose && prevClose !== 0)
                        ? ((lastPrice - prevClose) / prevClose) * 100
                        : null;

                    const data = {
                        instrumentKey: instrument.instrument_key,
                        tradingsymbol: instrument.tradingsymbol,
                        lastSyncDate: candleDate,
                        fiftyTwoWeekHigh: high,
                        fiftyTwoWeekLow: low,
                        lastPrice,
                        priceChange,
                        ema10,
                        ema21,
                        ema50,
                        avgVolume21d,
                        avgVolume1w,
                        lastUpdated: new Date(),
                        prevDayVolume: candles[0][5],
                        avgValueVolume21d,
                        minVolume3d,
                        trendIntensity,
                        closePrev1,
                        closePrev2,
                        avgClose126d,
                        avgClose200d,
                        avgClose21d,
                        minLow5d,
                        minVolume5d,
                    };

                    await dbWrapper.upsertInstrument52WeekStats(data);
                    syncedCount++;
                } catch (e) {
                    console.error(`Failed to process instrument ${instrument.instrument_key}:`, e.message);
                }
            }));

            if (i + batchSize < stocksToSync.length) {
                await new Promise((r) => setTimeout(r, 150));
            }
        }

        invalidateStatsCache();
        console.log(`✅ 52-week stats sync completed: updated ${syncedCount}/${stocksToSync.length} scripts.`);
        return { synced: syncedCount, skipped: stocks.length - stocksToSync.length, targetDate };
    })().finally(() => {
        syncStatsPromise = null;
    });

    return syncStatsPromise;
};
