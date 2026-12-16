import axios from 'axios';
import dbWrapper from '../utils/dbWrapper.js';
import universe from '../index/universe.json' with { type: 'json' };
import { fetchWithAnalyticsToken, getPrimaryAnalyticsToken } from '../utils/analyticsTokenHelper.js';

const MAX_POINTS_PER_DAY = 1500;
const SAMPLE_INTERVAL_MS = 15000;
const PERSIST_INTERVAL_MS = 30000;
const HYDRATE_COOLDOWN_MS = 60000;

const uniqueUniverseKeys = Array.from(
  new Set(universe.map((s) => s.instrument_key).filter(Boolean))
);

const getIstDateStr = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);

const getIstTimeStr = (d = new Date()) =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(d);

const isNseMarketOpenIst = () => {
  const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const day = ist.getDay();
  if (day === 0 || day === 6) return false;
  const mins = ist.getHours() * 60 + ist.getMinutes();
  return mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
};

let activeDate = getIstDateStr();
let points = [];
let latestQuotes = {};
let isInitialized = false;
let isDirty = false;
let lastHydratedAt = 0;
let hydratePromise = null;
let collectorStarted = false;

const ensureDayState = async () => {
  const todayIst = getIstDateStr();
  if (isInitialized && activeDate === todayIst) return;

  // Load today's snapshot if present; otherwise keep/load the latest snapshot so after-hours always has data
  const todaySnap = await dbWrapper.getWormSnapshot(todayIst);
  if (todaySnap) {
    activeDate = todaySnap.date;
    points = Array.isArray(todaySnap.points) ? todaySnap.points : [];
    latestQuotes = todaySnap.latestQuotes || {};
  } else if (!isInitialized) {
    const latestSnap = await dbWrapper.getWormSnapshot();
    if (latestSnap) {
      activeDate = latestSnap.date;
      points = Array.isArray(latestSnap.points) ? latestSnap.points : [];
      latestQuotes = latestSnap.latestQuotes || {};
    } else {
      activeDate = todayIst;
      points = [];
      latestQuotes = {};
    }
  } else if (isNseMarketOpenIst()) {
    // Roll over to new trading day once market opens
    activeDate = todayIst;
    points = [];
    latestQuotes = {};
  }
  isInitialized = true;
};

export const computeWormPoint = (quotesMap) => {
  if (!quotesMap) return null;
  const entries = Object.values(quotesMap);
  if (entries.length === 0) return null;

  let newHighs = 0;
  let newLows = 0;
  let strongStartCount = 0;
  let gapUpCount = 0;
  let gapDownCount = 0;
  let turnover = 0;
  let upTurnover = 0;
  let downTurnover = 0;
  let activeCount = 0;

  for (const q of entries) {
    const ltp = Number(q?.ltp) || 0;
    const high = Number(q?.high) || 0;
    const low = Number(q?.low) || 0;
    const vol = Number(q?.vol) || 0;
    const open = Number(q?.open) || ltp;
    const prevClose = Number(q?.prevClose) || 0;

    if (ltp > 0 && vol > 0) {
      activeCount++;
      if (high > 0 && ltp === high) newHighs++;
      if (low > 0 && ltp === low) newLows++;
      if (open > 0 && low >= open * 0.99) strongStartCount++;
      if (prevClose > 0 && open > prevClose) gapUpCount++;
      else if (prevClose > 0 && open < prevClose) gapDownCount++;

      const stockTurnover = ltp * vol;
      turnover += stockTurnover;
      if (ltp >= open) upTurnover += stockTurnover;
      else downTurnover += stockTurnover;
    }
  }

  if (activeCount === 0) return null;

  const strongStartRatio = strongStartCount / activeCount;
  const gapUpRatio = gapUpCount / activeCount;
  const gapDownRatio = gapDownCount / activeCount;

  const now = new Date();
  return {
    time: getIstTimeStr(now),
    ts: now.getTime(),
    newHighs,
    newLows,
    strongStartCount,
    strongStartRatio,
    gapUpCount,
    gapUpRatio,
    gapDownCount,
    gapDownRatio,
    activeCount,
    turnover,
    upTurnover,
    downTurnover,
  };
};

export const updateWormQuoteFromWs = (instrumentKey, ohlcDay, ltpcLtp, prevCloseVal) => {
  if (!instrumentKey) return;
  const todayIst = getIstDateStr();
  if (activeDate !== todayIst && isNseMarketOpenIst()) {
    activeDate = todayIst;
    points = [];
    latestQuotes = {};
    isDirty = true;
  }

  const prev = latestQuotes[instrumentKey] || {};
  const ltp = Number(ltpcLtp || ohlcDay?.close || prev.ltp) || 0;
  const open = Number(ohlcDay?.open || prev.open || ltp) || 0;
  const high = Number(ohlcDay?.high || prev.high || ltp) || 0;
  const low = Number(ohlcDay?.low || prev.low || ltp) || 0;
  const vol = Number(ohlcDay?.vol ?? prev.vol) || 0;
  const prevClose = Number(prevCloseVal) > 0 ? Number(prevCloseVal) : (Number(prev.prevClose) || 0);

  if (ltp <= 0 && vol <= 0) return;

  latestQuotes[instrumentKey] = {
    ltp,
    open,
    high,
    low,
    vol,
    ...(prevClose > 0 ? { prevClose } : {}),
    ts: Date.now(),
  };
  isDirty = true;
};

const persistIfDirty = async () => {
  if (!isDirty) return;
  isDirty = false;
  try {
    await dbWrapper.upsertWormSnapshot(activeDate, {
      points,
      latestQuotes,
    });
  } catch (err) {
    isDirty = true;
    console.error('[WormService] Failed to persist snapshot:', err.message);
  }
};

export const hydrateWormQuotesFromUpstox = async (force = false) => {
  const now = Date.now();
  if (!force && now - lastHydratedAt < HYDRATE_COOLDOWN_MS && Object.keys(latestQuotes).length > 0) {
    return;
  }
  if (hydratePromise) return hydratePromise;

  hydratePromise = (async () => {
    try {
      const token = await getPrimaryAnalyticsToken();
      if (!token) {
        console.warn('[WormService] No Upstox token available for REST quote hydration.');
        return;
      }

      const batchSize = 450;
      const hydrated = {};
      for (let i = 0; i < uniqueUniverseKeys.length; i += batchSize) {
        const chunk = uniqueUniverseKeys.slice(i, i + batchSize);
        const url = `https://api.upstox.com/v2/market-quote/quotes?instrument_key=${encodeURIComponent(chunk.join(','))}`;
        const resp = await fetchWithAnalyticsToken(url, {
          requireAuth: true,
          timeout: 15000,
          retries: 2,
        });

        const data = resp.data?.data || {};
        for (const quote of Object.values(data)) {
          const ik = quote?.instrument_token;
          if (!ik) continue;
          const ltp = Number(quote.last_price || quote.ohlc?.close) || 0;
          const open = Number(quote.ohlc?.open) || ltp;
          const high = Number(quote.ohlc?.high) || ltp;
          const low = Number(quote.ohlc?.low) || ltp;
          const vol = Number(quote.volume) || 0;
          const netChange = Number(quote.net_change);
          const prevClose =
            quote.net_change !== undefined && quote.net_change !== null && Number.isFinite(netChange) && ltp > 0
              ? Number((ltp - netChange).toFixed(2))
              : 0;
          if (ltp > 0) {
            hydrated[ik] = {
              ltp,
              open,
              high,
              low,
              vol,
              ...(prevClose > 0 ? { prevClose } : {}),
              ts: Date.now(),
            };
          }
        }
      }

      if (Object.keys(hydrated).length > 0) {
        const todayIst = getIstDateStr();
        if (activeDate !== todayIst && (points.length === 0 || isNseMarketOpenIst())) {
          activeDate = todayIst;
          if (isNseMarketOpenIst()) points = [];
        }
        latestQuotes = { ...latestQuotes, ...hydrated };
        if (points.length === 0) {
          const pt = computeWormPoint(latestQuotes);
          if (pt) points.push(pt);
        }
        lastHydratedAt = Date.now();
        isDirty = true;
        await persistIfDirty();
        console.log(`[WormService] Hydrated ${Object.keys(hydrated).length} quotes from Upstox REST API.`);
      }
    } catch (err) {
      console.error('[WormService] Quote hydration failed:', err.response?.data || err.message);
    } finally {
      hydratePromise = null;
    }
  })();

  return hydratePromise;
};

export const startWormCollector = async () => {
  await ensureDayState();
  if (collectorStarted) return;
  collectorStarted = true;

  if (Object.keys(latestQuotes).length === 0) {
    hydrateWormQuotesFromUpstox().catch(() => {});
  }

  setInterval(async () => {
    if (!isNseMarketOpenIst()) return;
    await ensureDayState();
    const point = computeWormPoint(latestQuotes);
    if (!point) return;

    points.push(point);
    if (points.length > MAX_POINTS_PER_DAY) {
      points = points.slice(-MAX_POINTS_PER_DAY);
    }
    isDirty = true;
  }, SAMPLE_INTERVAL_MS);

  setInterval(() => {
    persistIfDirty();
  }, PERSIST_INTERVAL_MS);
};

export const getLatestQuotesSnapshot = () => latestQuotes;

export const getWormSnapshotData = async ({ refresh = false } = {}) => {
  await ensureDayState();

  const needsQuotes = Object.keys(latestQuotes).length === 0;
  if (refresh || needsQuotes || points.length === 0) {
    await hydrateWormQuotesFromUpstox(refresh);
  }

  return {
    date: activeDate,
    points,
    latestQuotes,
  };
};
