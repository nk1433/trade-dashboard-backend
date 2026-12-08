import axios from "axios";
import express from "express";
import moment from "moment";

import { sequelize } from "../database/index.js";
import niftymidsmall400 from "../index/niftymidsmall400.json" with { type: 'json' };
import { calculatePctChange5Days } from "../utils/index.js";
import dbWrapper from '../utils/dbWrapper.js';
import { sync52WeekMarketBreadth, syncIntradayMarketBreadth } from "../services/marketBreadthService.js";
import { getWormSnapshotData } from "../services/wormService.js";
import { getSectorLeadersData, syncSectorHistoryCache } from "../services/sectorRotationService.js";
import verifyToken from "../middleware/authMiddleware.js";

const router = express.Router();

router.post("/sync-52week-marketbreath", verifyToken, async (req, res) => {
  const { fullSync } = req.query;
  try {
    const result = await sync52WeekMarketBreadth(fullSync);
    res.json(result);
  } catch (error) {
    console.error("Sync error:", error);
    res.status(500).json({ error: "Failed to sync 52-week breadth." });
  }
});

// Intraday sync — uses the public 30-min intraday API to get today's breadth
// without waiting for the overnight cron. No auth token required for the upstream API.
router.post("/sync-intraday-market-breadth", verifyToken, async (req, res) => {
  try {
    const result = await syncIntradayMarketBreadth();
    res.json(result);
  } catch (error) {
    console.error("[Intraday Sync] Error:", error);
    res.status(500).json({ error: "Failed to sync intraday market breadth." });
  }
});

router.post("/sync-daily-market-breadth", async (req, res) => {
  const stocks = niftymidsmall400;

  if (!Array.isArray(stocks) || stocks.length === 0) {
    return res.status(400).json({ error: "Invalid or empty stocks input" });
  }

  const dateMap = new Map();

  try {
    await sequelize.sync();

    // Get last synced date from MarketBreadth
    const lastRecord = await dbWrapper.getAllMarketBreadth({
      order: [["date", "DESC"]],
    });

    const lastSyncedDate = lastRecord ? moment(lastRecord.date) : null;
    const todayDate = moment().format("YYYY-MM-DD");

    // Start date is next day after last synced date or fallback to 10 days ago
    let startDate;
    if (lastSyncedDate && lastSyncedDate.isValid()) {
      startDate = lastSyncedDate.add(1, "days").format("YYYY-MM-DD");
    } else {
      startDate = moment().subtract(10, "days").format("YYYY-MM-DD");
    }

    // If startDate is after today, nothing to sync
    if (moment(startDate).isAfter(todayDate)) {
      return res.json({ message: "Market breadth already up-to-date." });
    }

    const batchSize = 50;
    const totalBatches = Math.ceil(stocks.length / batchSize);

    for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
      const batch = stocks.slice(batchIndex * batchSize, (batchIndex + 1) * batchSize);

      await Promise.all(batch.map(async (instrument) => {
        try {
          const instrumentKeyEncoded = encodeURIComponent(instrument.instrument_key);
          const url = `https://api.upstox.com/v3/historical-candle/${instrumentKeyEncoded}/days/1/${todayDate}/${startDate}`;
          const headers = { Accept: "application/json" };

          const response = await axios.get(url, { headers });
          const candles = response.data?.data?.candles || [];

          if (candles.length === 0) { return; }

          const pctChange5dMap = calculatePctChange5Days(candles.slice(0, 5));

          // Process each candle
          for (const candle of candles) {
            const date = candle[0].split("T")[0];
            const open = candle[1];
            const low = candle[3];
            const close = candle[4];
            const pctChange = ((close - open) / open) * 100;

            if (!dateMap.has(date)) {
              dateMap.set(date, {
                upCount: 0,
                downCount: 0,
                total: 0,
                up20Count: 0,
                down20Count: 0,
                strongStartCount: 0,
              });
            }

            const dayStats = dateMap.get(date);
            dayStats.total++;

            if (pctChange >= 4) { dayStats.upCount++; }
            else if (pctChange <= -4) { dayStats.downCount++; }

            if (open > 0 && low >= open * 0.99) { dayStats.strongStartCount++; }

            const pctChange5d = pctChange5dMap.get(date);
            if (pctChange5d !== undefined) {
              if (pctChange5d >= 20) { dayStats.up20Count++; }
              else if (pctChange5d <= -20) { dayStats.down20Count++; }
            }
          }
        } catch (e) {
          console.error(`Failed to process instrument ${instrument.instrument_key}:`, e.message);
        }
      }));

      // Optional delay to avoid API limits
      await new Promise(resolve => setTimeout(resolve, 5000));
    }

    // Upsert aggregated stats
    for (const [date, stats] of dateMap.entries()) {
      await dbWrapper.upsertMarketBreadth({
        date,
        up4Percent: stats.upCount,
        down4Percent: stats.downCount,
        totalStocks: stats.total,
        up20Pct5d: stats.up20Count || 0,
        down20Pct5d: stats.down20Count || 0,
        strongStartCount: stats.strongStartCount || 0,
      });
    }

    res.json({ message: "Daily market breadth synced successfully." });
  } catch (error) {
    console.error("Sync error:", error);
    res.status(500).json({ error: "Failed to sync daily market breadth." });
  }
});

router.get("/market-breadth", async (req, res) => {
  try {
    const breadthData = await dbWrapper.getAllMarketBreadth({
      order: [["date", "DESC"]]
    });

    res.json({
      status: "success",
      data: breadthData
    });
  } catch (error) {
    console.error("Failed to fetch market breadth:", error);
    res.status(500).json({ error: "Failed to retrieve market breadth data" });
  }
});

router.get("/universe", verifyToken, async (req, res) => {
  try {
    const universeData = await dbWrapper.getUniverse();
    res.json({
      status: "success",
      data: universeData,
      meta: {
        count: universeData.length
      }
    });
  } catch (error) {
    console.error("Failed to fetch universe:", error);
    res.status(500).json({ error: "Failed to retrieve universe data" });
  }
});

// Situational Awareness Insights Endpoints
router.get('/market-breadth/sa-insights', verifyToken, async (req, res) => {
  try {
    const insights = await dbWrapper.getAllSaInsights();
    res.json({
      status: "success",
      data: insights
    });
  } catch (error) {
    console.error("Failed to fetch SA insights:", error);
    res.status(500).json({ error: "Failed to retrieve SA insights" });
  }
});

router.post('/market-breadth/sa-insights', verifyToken, async (req, res) => {
  try {
    const {
      date, swingAge, strengthSource, allowedEntries, maxSizeCap,
      bias, exploitPlan, alternativePlan, whatHappening, whyHappening, whatNext,
      tradingObjectives, whatCanIDo, winningCharacteristics, setupWorked, setupDidntWork, notes,
      behaviorChecks
    } = req.body;

    if (!date) {
      return res.status(400).json({ error: "Date is required" });
    }

    const savedInsight = await dbWrapper.upsertSaInsight({
      date,
      swingAge,
      strengthSource,
      allowedEntries,
      maxSizeCap,
      bias,
      exploitPlan,
      alternativePlan,
      whatHappening,
      whyHappening,
      whatNext,
      tradingObjectives,
      whatCanIDo,
      winningCharacteristics,
      setupWorked,
      setupDidntWork,
      notes,
      behaviorChecks: behaviorChecks || {}
    });

    res.json({
      status: "success",
      data: savedInsight
    });
  } catch (error) {
    console.error("Failed to upsert SA insight:", error);
    res.status(500).json({ error: "Failed to save SA insight" });
  }
});

router.delete('/market-breadth/sa-insights/:date', verifyToken, async (req, res) => {
  try {
    const { date } = req.params;
    if (!date) {
      return res.status(400).json({ error: "Date is required" });
    }
    await dbWrapper.deleteSaInsight(date);
    res.json({ status: "success" });
  } catch (error) {
    console.error("Failed to delete SA insight:", error);
    res.status(500).json({ error: "Failed to delete SA insight" });
  }
});

router.get('/api/worm', verifyToken, async (req, res) => {
  try {
    const refresh = req.query.refresh === 'true';
    const data = await getWormSnapshotData({ refresh });
    res.json({ status: 'success', data });
  } catch (error) {
    console.error('Failed to fetch Worm snapshot:', error);
    res.status(500).json({ status: 'error', error: 'Failed to retrieve Worm snapshot' });
  }
});

router.get('/api/sector-leaders', verifyToken, async (req, res) => {
  try {
    const groupBy = req.query.groupBy === 'industry' ? 'industry' : 'sector';
    const benchmark = req.query.benchmark || 'MIDSMALL_400';
    const timeframe = ['1W', '1M', '3M', '6M'].includes(req.query.timeframe)
      ? req.query.timeframe
      : '1M';
    const refresh = req.query.refresh === 'true';

    const data = await getSectorLeadersData({ groupBy, benchmark, timeframe, refresh });
    res.json({ status: 'success', data });
  } catch (error) {
    console.error('Failed to fetch sector leaders:', error);
    res.status(500).json({ status: 'error', error: 'Failed to retrieve sector leaders data' });
  }
});

router.post('/api/sector-leaders/sync', verifyToken, async (req, res) => {
  try {
    const cache = await syncSectorHistoryCache();
    res.json({
      status: 'success',
      data: {
        date: cache?.date,
        datesCount: cache?.dates?.length || 0,
        stocksCount: Object.keys(cache?.stockCloses || {}).length,
      },
    });
  } catch (error) {
    console.error('Failed to sync sector leaders:', error);
    res.status(500).json({ status: 'error', error: 'Failed to sync sector leaders cache' });
  }
});

const fetchUpstoxCandlesWithRetry = async (url, retries = 2) => {
  let token = process.env.UPSTOXS_ANALYTICS_TOKEN;
  if (!token) {
    try {
      token = await dbWrapper.getTokenFromDB();
    } catch {
      token = null;
    }
  }
  const headers = {
    Accept: 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await axios.get(url, { headers, timeout: 15000 });
      return response.data;
    } catch (err) {
      const status = err?.response?.status;
      if (status === 401 && headers.Authorization) {
        delete headers.Authorization;
        continue;
      }
      if (status === 429 && attempt < retries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
};

// In-memory candle cache & in-flight deduplication to avoid Upstox 429 rate limits
const CANDLE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const historicalCandleCache = new Map(); // key -> { dateStr, fetchedAt, candles }
const inFlightCandleRequests = new Map();

const getIstToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

router.get('/api/candles/historical', verifyToken, async (req, res) => {
  try {
    const { instrumentKey, category, value, fromDate, toDate } = req.query;
    if (!instrumentKey || !category || !value || !fromDate || !toDate) {
      return res.status(400).json({ status: 'error', error: 'Missing required candle parameters' });
    }

    const isDwm = ['days', 'weeks', 'months'].includes(category);
    const todayStr = getIstToday();

    if (isDwm) {
      const cacheKey = `${instrumentKey}|${category}|${value}`;
      const cached = historicalCandleCache.get(cacheKey);
      const isFresh = cached && cached.dateStr === todayStr && (Date.now() - cached.fetchedAt) < CANDLE_CACHE_TTL_MS;

      let allCandles = isFresh ? cached.candles : null;

      if (!allCandles) {
        if (!inFlightCandleRequests.has(cacheKey)) {
          const wideStart = moment(todayStr).subtract(6, 'years').format('YYYY-MM-DD');
          const url = `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(instrumentKey)}/${category}/${value}/${todayStr}/${wideStart}`;
          const p = fetchUpstoxCandlesWithRetry(url, 1)
            .then((data) => {
              const candles = data?.data?.candles || [];
              historicalCandleCache.set(cacheKey, {
                dateStr: todayStr,
                fetchedAt: Date.now(),
                candles,
              });
              return candles;
            })
            .finally(() => {
              inFlightCandleRequests.delete(cacheKey);
            });
          inFlightCandleRequests.set(cacheKey, p);
        }
        allCandles = await inFlightCandleRequests.get(cacheKey);
      }

      const filtered = allCandles.filter((c) => {
        const d = String(c[0]).split('T')[0];
        return d >= fromDate && d <= toDate;
      });

      return res.json({ status: 'success', data: { candles: filtered } });
    }

    const url = `https://api.upstox.com/v3/historical-candle/${encodeURIComponent(instrumentKey)}/${category}/${value}/${toDate}/${fromDate}`;
    const data = await fetchUpstoxCandlesWithRetry(url, 1);
    res.json(data);
  } catch (error) {
    const status = error?.response?.status || 500;
    res.status(status).json(error?.response?.data || { status: 'error', error: 'Failed to fetch historical candles' });
  }
});

router.get('/api/candles/intraday', verifyToken, async (req, res) => {
  try {
    const { instrumentKey, category, value } = req.query;
    if (!instrumentKey || !category || !value) {
      return res.status(400).json({ status: 'error', error: 'Missing required candle parameters' });
    }
    const url = `https://api.upstox.com/v3/historical-candle/intraday/${encodeURIComponent(instrumentKey)}/${category}/${value}`;
    const data = await fetchUpstoxCandlesWithRetry(url);
    res.json(data);
  } catch (error) {
    const status = error?.response?.status || 500;
    res.status(status).json(error?.response?.data || { status: 'error', error: 'Failed to fetch intraday candles' });
  }
});

export default router;