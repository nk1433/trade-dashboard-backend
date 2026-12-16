import axios from 'axios';
import mongoose from 'mongoose';
import moment from 'moment';
import universe from '../index/universe.json' with { type: 'json' };
import dbWrapper from '../utils/dbWrapper.js';
import SectorHistoryCache from '../schema/Mongo/sectorHistoryCache.js';
import { fetchWithAnalyticsToken } from '../utils/analyticsTokenHelper.js';

export const BENCHMARKS = [
  { id: 'NIFTY_50', label: 'Nifty 50', instrumentKey: 'NSE_INDEX|Nifty 50' },
  { id: 'MIDCAP_SELECT', label: 'Midcap Select', instrumentKey: 'NSE_INDEX|NIFTY MID SELECT' },
  { id: 'MIDSMALL_400', label: 'MidSmall 400', instrumentKey: 'NSE_INDEX|NIFTY MIDSML 400' },
  { id: 'SMALLCAP_250', label: 'Smallcap 250', instrumentKey: 'NSE_INDEX|NIFTY SMLCAP 250' },
  { id: 'NIFTY_500', label: 'Nifty 500', instrumentKey: 'NSE_INDEX|Nifty 500' },
];

const TIMEFRAME_TRADING_DAYS = {
  '1W': 6,
  '1M': 22,
  '3M': 66,
  '6M': 130,
};

let memoryCache = null; // { date, dates, benchmarkCloses, stockCloses, builtAt }
let buildPromise = null;

const getIstDateStr = (d = new Date()) =>
  d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const isMongoConnected = () => mongoose.connection?.readyState === 1;

const fetchCandlesWithRetry = async (instrumentKey, startDate, endDate, _token, retries = 3) => {
  const encodedKey = encodeURIComponent(instrumentKey);
  const url = `https://api.upstox.com/v3/historical-candle/${encodedKey}/days/1/${endDate}/${startDate}`;
  try {
    const res = await fetchWithAnalyticsToken(url, { retries, timeout: 15000 });
    return res.data?.data?.candles || [];
  } catch {
    return [];
  }
};

const buildHistoryCache = async () => {
  const todayIst = getIstDateStr();
  const endDate = todayIst;
  // ~220 calendar days easily yields 135+ NSE trading days (6M + 5d rank lookback)
  const startDate = moment(todayIst).subtract(225, 'days').format('YYYY-MM-DD');

  let token = null;
  try {
    token = process.env.UPSTOXS_ANALYTICS_TOKEN || (await dbWrapper.getTokenFromDB());
  } catch {
    token = process.env.UPSTOXS_ANALYTICS_TOKEN || null;
  }

  // Only fetch stocks that belong to a sector or industry
  const classifiedStocks = universe.filter((s) => s.sector || s.industry);

  // 1. Fetch benchmarks first so we establish canonical NSE trading dates
  const benchmarkMaps = {};
  const canonicalDatesSet = new Set();

  await Promise.all(
    BENCHMARKS.map(async (b) => {
      const candles = await fetchCandlesWithRetry(b.instrumentKey, startDate, endDate, token);
      const map = new Map();
      for (const c of candles) {
        const d = String(c[0]).split('T')[0];
        const close = Number(c[4]);
        if (d && close > 0) {
          map.set(d, close);
          if (b.id === 'NIFTY_50' || b.id === 'NIFTY_500') {
            canonicalDatesSet.add(d);
          }
        }
      }
      benchmarkMaps[b.id] = map;
    })
  );

  // Fallback if NIFTY_50/500 missed dates
  if (canonicalDatesSet.size === 0) {
    for (const m of Object.values(benchmarkMaps)) {
      for (const d of m.keys()) canonicalDatesSet.add(d);
    }
  }

  const dates = Array.from(canonicalDatesSet).sort();
  if (dates.length === 0) {
    return { date: todayIst, dates: [], benchmarkCloses: {}, stockCloses: {}, builtAt: Date.now() };
  }

  const alignToDates = (dateCloseMap) => {
    const arr = new Array(dates.length).fill(null);
    let lastValid = null;
    for (let i = 0; i < dates.length; i++) {
      const val = dateCloseMap.get(dates[i]);
      if (val && val > 0) {
        lastValid = val;
        arr[i] = val;
      } else if (lastValid !== null) {
        arr[i] = lastValid;
      }
    }
    return arr;
  };

  const benchmarkCloses = {};
  for (const b of BENCHMARKS) {
    benchmarkCloses[b.id] = alignToDates(benchmarkMaps[b.id]);
  }

  // 2. Batch-fetch stock daily closes (stay well under Upstox 500 req/min / Cloudflare limits)
  const stockCloses = {};
  const batchSize = 5;
  for (let i = 0; i < classifiedStocks.length; i += batchSize) {
    const batch = classifiedStocks.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (stock) => {
        const candles = await fetchCandlesWithRetry(stock.instrument_key, startDate, endDate, token);
        if (!candles.length) return;
        const map = new Map();
        for (const c of candles) {
          const d = String(c[0]).split('T')[0];
          const close = Number(c[4]);
          if (d && close > 0) map.set(d, close);
        }
        const aligned = alignToDates(map);
        if (aligned[aligned.length - 1] !== null) {
          stockCloses[stock.instrument_key] = aligned;
        }
      })
    );
    if (i + batchSize < classifiedStocks.length) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  const cache = {
    date: todayIst,
    dates,
    benchmarkCloses,
    stockCloses,
    builtAt: Date.now(),
  };

  memoryCache = cache;

  if (isMongoConnected()) {
    try {
      await SectorHistoryCache.findOneAndUpdate(
        { date: todayIst },
        { $set: { dates, benchmarkCloses, stockCloses } },
        { upsert: true, new: true }
      ).lean().exec();
    } catch (err) {
      console.warn('[SectorRotation] Failed saving cache to Mongo:', err.message);
    }
  }

  return cache;
};

const isAfterMarketCloseIst = () => {
  const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const day = ist.getDay();
  if (day === 0 || day === 6) return false;
  const mins = ist.getHours() * 60 + ist.getMinutes();
  return mins >= 15 * 60 + 45;
};

const isCacheStaleForToday = (cache, todayIst) => {
  if (!cache || !cache.dates?.length) return true;
  if (cache.date !== todayIst) return true;
  const latestCandleDate = cache.dates[cache.dates.length - 1];
  if (isAfterMarketCloseIst() && latestCandleDate !== todayIst) return true;
  return false;
};

const ensureHistoryCache = async (forceRefresh = false) => {
  const todayIst = getIstDateStr();

  if (!forceRefresh && memoryCache && memoryCache.dates?.length > 0) {
    // If memoryCache is from an older day or missing today's EOD after close, trigger background refresh
    if (isCacheStaleForToday(memoryCache, todayIst) && !buildPromise) {
      buildPromise = buildHistoryCache().finally(() => {
        buildPromise = null;
      });
    }
    return { cache: memoryCache, building: Boolean(buildPromise) };
  }

  if (!forceRefresh && isMongoConnected()) {
    try {
      // Load latest available static cache immediately (today's or most recent EOD, just like MM)
      const doc = await SectorHistoryCache.findOne().sort({ date: -1 }).lean().exec();
      if (doc && Array.isArray(doc.dates) && doc.dates.length > 0) {
        memoryCache = {
          date: doc.date,
          dates: doc.dates,
          benchmarkCloses: doc.benchmarkCloses || {},
          stockCloses: doc.stockCloses || {},
          builtAt: doc.updatedAt ? new Date(doc.updatedAt).getTime() : Date.now(),
        };
        if (isCacheStaleForToday(memoryCache, todayIst) && !buildPromise) {
          buildPromise = buildHistoryCache().finally(() => {
            buildPromise = null;
          });
        }
        return { cache: memoryCache, building: Boolean(buildPromise) };
      }
    } catch (err) {
      console.warn('[SectorRotation] Failed reading cache from Mongo:', err.message);
    }
  }

  // Kick off background sync instead of blocking the HTTP request
  if (!buildPromise) {
    buildPromise = buildHistoryCache().finally(() => {
      buildPromise = null;
    });
  }
  return { cache: memoryCache, building: true };
};

export const syncSectorHistoryCache = async () => {
  if (buildPromise) return buildPromise;
  buildPromise = buildHistoryCache().finally(() => {
    buildPromise = null;
  });
  return buildPromise;
};

export const getSectorLeadersData = async ({
  groupBy = 'sector',
  benchmark = 'MIDSMALL_400',
  timeframe = '1M',
  refresh = false,
} = {}) => {
  const { cache: baseCache, building } = await ensureHistoryCache(refresh);

  const selectedBench = BENCHMARKS.find((b) => b.id === benchmark) || BENCHMARKS[2];

  if (!baseCache || !baseCache.dates || baseCache.dates.length < 2) {
    return {
      building,
      groupBy,
      benchmark: selectedBench,
      benchmarks: BENCHMARKS,
      timeframe,
      dates: [],
      benchmarkSeries: [],
      groups: [],
    };
  }

  const { dates, benchmarkCloses, stockCloses } = baseCache;
  const benchArrAll = benchmarkCloses[selectedBench.id] || benchmarkCloses.NIFTY_500 || [];

  if (dates.length < 2 || benchArrAll.length < 2) {
    return {
      building,
      groupBy,
      benchmark: selectedBench,
      benchmarks: BENCHMARKS,
      timeframe,
      dates: [],
      benchmarkSeries: [],
      groups: [],
    };
  }

  const totalDays = dates.length;
  const requestedPoints = TIMEFRAME_TRADING_DAYS[timeframe] || TIMEFRAME_TRADING_DAYS['1M'];
  const windowLen = Math.min(totalDays, requestedPoints);
  const startIdx = totalDays - windowLen;

  // Extra 5 days prior to startIdx for rolling 5-day RS rank at window start
  const lookback = 5;
  const benchBase = benchArrAll[startIdx];
  const datesWindow = dates.slice(startIdx);
  const benchWindow = benchArrAll.slice(startIdx);
  const benchmarkSeries = benchWindow.map((val) =>
    benchBase > 0 && val > 0 ? Number(((val / benchBase) * 100).toFixed(2)) : 100
  );
  const benchReturnPct = benchmarkSeries[benchmarkSeries.length - 1] - 100;

  // Group universe scripts by sector or industry
  const groupField = groupBy === 'industry' ? 'industry' : 'sector';
  const minStocks = groupBy === 'industry' ? 2 : 3;
  const groupedStocks = new Map();

  for (const s of universe) {
    const groupName = s[groupField];
    if (!groupName) continue;
    const arr = stockCloses[s.instrument_key];
    if (!arr || !arr[startIdx] || !arr[totalDays - 1]) continue;
    if (!groupedStocks.has(groupName)) groupedStocks.set(groupName, []);
    groupedStocks.get(groupName).push(s);
  }

  const groupsRaw = [];

  for (const [name, stocks] of groupedStocks.entries()) {
    if (stocks.length < minStocks) continue;

    // Equal-weighted group rebased curve over [startIdx .. totalDays - 1]
    const groupNorm = new Array(windowLen).fill(100);
    const rsSeries = new Array(windowLen).fill(100);

    for (let w = 0; w < windowLen; w++) {
      const idx = startIdx + w;
      let sumNorm = 0;
      let count = 0;
      for (const s of stocks) {
        const arr = stockCloses[s.instrument_key];
        const base = arr[startIdx];
        const cur = arr[idx];
        if (base > 0 && cur > 0) {
          sumNorm += (cur / base) * 100;
          count++;
        }
      }
      const gVal = count > 0 ? sumNorm / count : 100;
      groupNorm[w] = gVal;
      const bVal = benchmarkSeries[w] || 100;
      rsSeries[w] = Number(((gVal / bVal) * 100).toFixed(2));
    }

    // Rolling 5-day RS return across all indices in window (using prior lookback days if available)
    const rolling5dRsReturn = new Array(windowLen).fill(0);
    for (let w = 0; w < windowLen; w++) {
      const idx = startIdx + w;
      const prevIdx = Math.max(0, idx - lookback);
      let sumRatio = 0;
      let count = 0;
      for (const s of stocks) {
        const arr = stockCloses[s.instrument_key];
        const p = arr[prevIdx];
        const c = arr[idx];
        if (p > 0 && c > 0) {
          sumRatio += c / p;
          count++;
        }
      }
      const g5 = count > 0 ? sumRatio / count : 1;
      const bPrev = benchArrAll[prevIdx];
      const bCur = benchArrAll[idx];
      const b5 = bPrev > 0 && bCur > 0 ? bCur / bPrev : 1;
      rolling5dRsReturn[w] = (g5 / b5 - 1) * 100;
    }

    // Stock-level breakdown, breadth, intraday move, and single-stock concentration detection
    let beatingCount = 0;
    let sumIntradayPct = 0;
    let intradayCount = 0;
    const constituentDetails = [];

    for (const s of stocks) {
      const arr = stockCloses[s.instrument_key];
      const baseClose = arr[startIdx];
      const lastClose = arr[totalDays - 1];
      const prevDayClose = totalDays >= 2 ? arr[totalDays - 2] : lastClose;

      const stockPeriodReturn = ((lastClose - baseClose) / baseClose) * 100;
      const stockExcess = stockPeriodReturn - benchReturnPct;
      if (stockPeriodReturn > benchReturnPct) beatingCount++;

      const stockIntradayPct = prevDayClose > 0 ? ((lastClose - prevDayClose) / prevDayClose) * 100 : 0;
      if (prevDayClose > 0) {
        sumIntradayPct += stockIntradayPct;
        intradayCount++;
      }

      constituentDetails.push({
        symbol: s.tradingsymbol,
        name: s.name,
        instrumentKey: s.instrument_key,
        lastPrice: Number(lastClose.toFixed(2)),
        periodReturnPct: Number(stockPeriodReturn.toFixed(2)),
        excessReturnPct: Number(stockExcess.toFixed(2)),
        intradayPct: Number(stockIntradayPct.toFixed(2)),
        beatBenchmark: stockPeriodReturn > benchReturnPct,
      });
    }

    constituentDetails.sort((a, b) => b.periodReturnPct - a.periodReturnPct);

    const periodReturnPct = Number((groupNorm[windowLen - 1] - 100).toFixed(2));
    const excessReturnPct = Number((periodReturnPct - benchReturnPct).toFixed(2));
    const currentRs = rsSeries[windowLen - 1];
    const rs5dAgo = rsSeries[Math.max(0, windowLen - 6)];
    const rsChange5d = Number((currentRs - rs5dAgo).toFixed(2));
    const intradayPct = intradayCount > 0 ? Number((sumIntradayPct / intradayCount).toFixed(2)) : 0;

    // Detect if a single stock carries >= 45% of the group's positive gain
    let drivenBy = null;
    if (stocks.length >= 3 && periodReturnPct > 1) {
      const posContrib = constituentDetails.filter((st) => st.periodReturnPct > 0);
      const totalPosSum = posContrib.reduce((acc, st) => acc + st.periodReturnPct, 0);
      const top = posContrib[0];
      if (top && totalPosSum > 0 && top.periodReturnPct / totalPosSum >= 0.45) {
        drivenBy = top.symbol;
      }
    }

    groupsRaw.push({
      name,
      totalCount: stocks.length,
      beatingCount,
      periodReturnPct,
      excessReturnPct,
      currentRs,
      rsChange5d,
      intradayPct,
      drivenBy,
      rsSeries,
      rolling5dRsReturn,
      stocks: constituentDetails,
    });
  }

  // Compute cross-sectional percentile Rank 0-100 on each day t across all groups
  const nGroups = groupsRaw.length;
  for (const g of groupsRaw) {
    g.rankSeries = new Array(windowLen).fill(50);
  }

  if (nGroups > 1) {
    for (let w = 0; w < windowLen; w++) {
      const ordered = groupsRaw
        .map((g, idx) => ({ idx, val: g.rolling5dRsReturn[w] }))
        .sort((a, b) => a.val - b.val);
      for (let pos = 0; pos < ordered.length; pos++) {
        const rank = Math.round((pos / (nGroups - 1)) * 100);
        groupsRaw[ordered[pos].idx].rankSeries[w] = rank;
      }
    }
  }

  const groups = groupsRaw.map(({ rolling5dRsReturn, ...rest }) => ({
    ...rest,
    currentRank: rest.rankSeries[windowLen - 1],
    rankChange5d: rest.rankSeries[windowLen - 1] - rest.rankSeries[Math.max(0, windowLen - 6)],
  }));

  // Sort highest current RS first (users can also sort by Rank in UI)
  groups.sort((a, b) => b.currentRs - a.currentRs);

  return {
    building,
    cacheDate: baseCache.date,
    groupBy,
    benchmark: selectedBench,
    benchmarks: BENCHMARKS,
    timeframe,
    benchReturnPct: Number(benchReturnPct.toFixed(2)),
    dates: datesWindow,
    benchmarkSeries,
    groups,
    lastBuiltAt: baseCache.builtAt,
  };
};
