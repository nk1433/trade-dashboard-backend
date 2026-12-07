import axios from 'axios';
import mongoose from 'mongoose';
import moment from 'moment';
import universe from '../index/universe.json' with { type: 'json' };
import dbWrapper from '../utils/dbWrapper.js';
import SectorHistoryCache from '../schema/Mongo/sectorHistoryCache.js';
import { getLatestQuotesSnapshot } from './wormService.js';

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

const fetchCandlesWithRetry = async (instrumentKey, startDate, endDate, token, retries = 2) => {
  const encodedKey = encodeURIComponent(instrumentKey);
  const url = `https://api.upstox.com/v3/historical-candle/${encodedKey}/days/1/${endDate}/${startDate}`;
  const headers = {
    Accept: 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await axios.get(url, { headers, timeout: 15000 });
      return res.data?.data?.candles || [];
    } catch (err) {
      if (err.response?.status === 429 && attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      return [];
    }
  }
  return [];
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

  // 2. Batch-fetch stock daily closes
  const stockCloses = {};
  const batchSize = 15;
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
      await new Promise((r) => setTimeout(r, 80));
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

const ensureHistoryCache = async (forceRefresh = false) => {
  const todayIst = getIstDateStr();

  if (!forceRefresh && memoryCache && memoryCache.date === todayIst && memoryCache.dates?.length > 0) {
    return memoryCache;
  }

  if (!forceRefresh && isMongoConnected()) {
    try {
      const doc = await SectorHistoryCache.findOne({ date: todayIst }).lean().exec();
      if (doc && Array.isArray(doc.dates) && doc.dates.length > 0) {
        memoryCache = {
          date: doc.date,
          dates: doc.dates,
          benchmarkCloses: doc.benchmarkCloses || {},
          stockCloses: doc.stockCloses || {},
          builtAt: Date.now(),
        };
        return memoryCache;
      }
    } catch (err) {
      console.warn('[SectorRotation] Failed reading cache from Mongo:', err.message);
    }
  }

  if (!buildPromise) {
    buildPromise = buildHistoryCache().finally(() => {
      buildPromise = null;
    });
  }
  return buildPromise;
};

const overlayLiveIntraday = async (cache) => {
  const todayIst = getIstDateStr();
  const quotesMap = getLatestQuotesSnapshot();
  const hasLiveQuotes = quotesMap && Object.keys(quotesMap).length > 0;

  // Clone top-level structures cleanly so cached baseline isn't mutated in place
  let dates = [...cache.dates];
  const benchmarkCloses = {};
  for (const [k, arr] of Object.entries(cache.benchmarkCloses)) {
    benchmarkCloses[k] = [...arr];
  }
  const stockCloses = {};
  for (const [k, arr] of Object.entries(cache.stockCloses)) {
    stockCloses[k] = [...arr];
  }

  if (!hasLiveQuotes || dates.length === 0) {
    return { dates, benchmarkCloses, stockCloses };
  }

  const lastDate = dates[dates.length - 1];
  const appendToday = lastDate !== todayIst;
  if (appendToday) {
    dates.push(todayIst);
    for (const key of Object.keys(benchmarkCloses)) {
      const arr = benchmarkCloses[key];
      arr.push(arr[arr.length - 1]);
    }
    for (const key of Object.keys(stockCloses)) {
      const arr = stockCloses[key];
      arr.push(arr[arr.length - 1]);
    }
  }

  const lastIdx = dates.length - 1;
  for (const [ik, q] of Object.entries(quotesMap)) {
    const ltp = Number(q?.ltp);
    if (ltp > 0 && stockCloses[ik]) {
      stockCloses[ik][lastIdx] = ltp;
    }
  }

  // Also fetch live benchmark LTPs if token exists so RS benchmark stays in sync intraday
  try {
    const token = process.env.UPSTOXS_ANALYTICS_TOKEN || (await dbWrapper.getTokenFromDB());
    if (token) {
      const keysParam = BENCHMARKS.map((b) => encodeURIComponent(b.instrumentKey)).join(',');
      const url = `https://api.upstox.com/v2/market-quote/ltp?instrument_key=${keysParam}`;
      const res = await axios.get(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        timeout: 8000,
      });
      const data = res.data?.data || {};
      for (const b of BENCHMARKS) {
        const colonKey = b.instrumentKey.replace('|', ':');
        const entry = data[colonKey] || data[b.instrumentKey];
        const ltp = Number(entry?.last_price);
        if (ltp > 0 && benchmarkCloses[b.id]) {
          benchmarkCloses[b.id][lastIdx] = ltp;
        }
      }
    }
  } catch {
    // Ignore live index quote errors outside market hours
  }

  return { dates, benchmarkCloses, stockCloses };
};

export const getSectorLeadersData = async ({
  groupBy = 'sector',
  benchmark = 'MIDSMALL_400',
  timeframe = '1M',
  refresh = false,
} = {}) => {
  const baseCache = await ensureHistoryCache(refresh);
  const { dates, benchmarkCloses, stockCloses } = await overlayLiveIntraday(baseCache);

  const selectedBench = BENCHMARKS.find((b) => b.id === benchmark) || BENCHMARKS[2];
  const benchArrAll = benchmarkCloses[selectedBench.id] || benchmarkCloses.NIFTY_500 || [];

  if (dates.length < 2 || benchArrAll.length < 2) {
    return {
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
