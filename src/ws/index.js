import dotenv from 'dotenv';
import UpstoxClient from "upstox-js-sdk";
import universe from '../index/universe.json' with { type: "json" };
import { processNewHighScan, process4PercentBOScan, processBollarBOScan, processSLTBScan, processBullishReversalScan, processAntsScan } from "../utils/scans.js";
import dbWrapper from '../utils/dbWrapper.js';
import { processLiveTickForPaperOrders } from '../services/paperExecutionService.js';
import { startWormCollector, updateWormQuoteFromWs } from '../services/wormService.js';
import { getPrimaryAnalyticsToken } from '../utils/analyticsTokenHelper.js';

dotenv.config();

// Upstox Normal tier combined Full subscription limit is 1500 instrument keys
const MAX_NORMAL_FULL_KEYS = 1500;
const stockUniverse = Array.from(
  new Set(universe.map((script) => script.instrument_key).filter(Boolean))
).slice(0, MAX_NORMAL_FULL_KEYS);

const isNseMarketOpenIst = () => {
  const ist = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const day = ist.getDay();
  if (day === 0 || day === 6) return false;
  const mins = ist.getHours() * 60 + ist.getMinutes();
  return mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30;
};

const getTodayNseOpenMs = () => {
  const todayIst = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  return new Date(`${todayIst}T09:15:00+05:30`).getTime();
};

export const connectWsUpstoxs = async (retryCount = 0) => {
  const token = await getPrimaryAnalyticsToken();
  const defaultClient = UpstoxClient.ApiClient.instance;
  const OAUTH2 = defaultClient.authentications["OAUTH2"];

  if (token) {
    OAUTH2.accessToken = token;
  } else {
    OAUTH2.accessToken = await dbWrapper.getTokenFromDB();
  }

  if (!OAUTH2.accessToken) {
    console.warn('⚠️ No Upstox token available for backend WebSocket.');
    return;
  }

  console.log('🔑 Token retrieved for WebSocket connection:', OAUTH2.accessToken.slice(-10));

  const streamer = new UpstoxClient.MarketDataStreamerV3(stockUniverse, "full");
  streamer.autoReconnect(false);
  streamer.connect();
  startWormCollector().catch((err) => {
    console.error('[WormService] Failed to start collector:', err.message);
  });

  let lastMessageAt = Date.now();
  let isReconnecting = false;
  let watchdogTimer = null;

  const cleanupWatchdog = () => {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const handleReconnect = () => {
    if (isReconnecting) return;
    isReconnecting = true;
    cleanupWatchdog();

    const delay = Math.min(5000 * Math.pow(2, retryCount), 60000);
    console.log(`⏳ Reconnecting backend WS in ${delay / 1000}s (Retry ${retryCount + 1})...`);
    setTimeout(() => {
      connectWsUpstoxs(retryCount + 1);
    }, delay);
  };

  streamer.on("open", () => {
    console.log("✅ WebSocket connected successfully.");
    retryCount = 0;
    lastMessageAt = Date.now();

    cleanupWatchdog();
    watchdogTimer = setInterval(() => {
      if (isNseMarketOpenIst() && Date.now() - lastMessageAt > 60000) {
        console.warn("⚠️ Backend WS stale during market hours (>60s without ticks). Reconnecting...");
        try {
          streamer.disconnect?.();
        } catch {
          // ignore disconnect errors
        }
        handleReconnect();
      }
    }, 20000);
  });

  let lastPreMarketLogTime = 0;

  streamer.on("message", async (data) => {
    lastMessageAt = Date.now();
    try {
      const parsed = JSON.parse(data.toString("utf-8"));
      if (parsed.type !== "live_feed" || !parsed.feeds) return;

      const now = Date.now();
      const istDate = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
      const isPreMarket = istDate.getHours() === 9 && istDate.getMinutes() >= 0 && istDate.getMinutes() <= 15;

      if (isPreMarket && now - lastPreMarketLogTime > 10000) {
        lastPreMarketLogTime = now;
        const sampleSymbol = Object.keys(parsed.feeds)[0];
        if (sampleSymbol) {
          console.log(`\n[Pre-Market Sample] ${sampleSymbol}:`, JSON.stringify(parsed.feeds[sampleSymbol], null, 2));
        }
      }

      for (const symbol in parsed.feeds) {
        const feed = parsed.feeds[symbol];
        const ohlcDay = feed?.fullFeed?.marketFF?.marketOHLC?.ohlc?.find(x => x.interval === "1d");
        const ltpc = feed?.fullFeed?.marketFF?.ltpc;
        const liveLtp = ltpc?.ltp || ohlcDay?.close;
        const liveCp = ltpc?.cp;

        if (liveLtp > 0) {
          processLiveTickForPaperOrders(symbol, liveLtp).catch((err) => {
            console.error(`[PaperMatcher] Tick error for ${symbol}:`, err.message);
          });
        }

        if (ohlcDay || liveLtp > 0) {
          updateWormQuoteFromWs(symbol, ohlcDay, liveLtp, liveCp);
        }

        // Only evaluate intraday breakout/breakdown scans during regular NSE hours (09:15 - 15:30 IST)
        // and only when ltpc.ltt confirms a real trade happened at/after today's 09:15 IST open
        // (ohlc.ts is midnight 00:00 IST of today even when ltt is still yesterday's close).
        const lttMs = Number(ltpc?.ltt) || 0;
        if (!isNseMarketOpenIst() || !ohlcDay || (lttMs > 0 && lttMs < getTodayNseOpenMs())) continue;

        processNewHighScan(symbol, ohlcDay, parsed.currentTs);
        process4PercentBOScan(symbol, ohlcDay, parsed.currentTs, liveCp);
        processBollarBOScan(symbol, ohlcDay, parsed.currentTs);
        processSLTBScan(symbol, ohlcDay, parsed.currentTs);
        processBullishReversalScan(symbol, ohlcDay, parsed.currentTs);
        processAntsScan(symbol, ohlcDay, parsed.currentTs);
      }
    } catch (err) {
      console.error("Error processing stream data:", err);
    }
  });

  streamer.on('error', (err) => {
    console.error('Upstox MarketDataStreamerV3 error:', err.message);
    if (err.message === "Unexpected server response: 401") {
      console.log('⚠️ Token expired (401). Please re-login to Upstox.');
    }
    handleReconnect();
  });

  streamer.on("close", (data) => {
    console.log("Connection closed.", data);
    handleReconnect();
  });
};
