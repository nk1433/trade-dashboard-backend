import axios from 'axios';
import dbWrapper from '../utils/dbWrapper.js';
import { SANDBOX_BASE, sandboxHeaders, getValidSandboxToken } from '../utils/sandboxTokenHelper.js';

const CACHE_TTL_MS = 10000;
let cacheLastLoadedAt = 0;
let cachedPendingTrades = [];
let cachedSlHoldings = [];
let cacheRefreshPromise = null;

const inFlightTradeIds = new Set();
const inFlightSlKeys = new Set();

const toPlain = (doc) => {
  if (!doc) return null;
  if (typeof doc.toJSON === 'function') return doc.toJSON();
  if (typeof doc.toObject === 'function') return doc.toObject();
  return doc;
};

const getRecordId = (doc) => String(doc?._id || doc?.id || '');

export const invalidatePaperMatcherCache = () => {
  cacheLastLoadedAt = 0;
};

const refreshMatcherCache = async (force = false) => {
  const now = Date.now();
  if (!force && now - cacheLastLoadedAt < CACHE_TTL_MS) return;
  if (cacheRefreshPromise) return cacheRefreshPromise;

  cacheRefreshPromise = (async () => {
    try {
      const [pending, portfolios] = await Promise.all([
        dbWrapper.getPendingPaperTrades(),
        dbWrapper.getAllPaperPortfolios(),
      ]);

      cachedPendingTrades = (pending || []).map(toPlain);

      const slList = [];
      for (const rawPortfolio of portfolios || []) {
        const portfolio = toPlain(rawPortfolio);
        if (!portfolio?.holdings?.length) continue;
        for (const h of portfolio.holdings) {
          if (Number(h.sl) > 0 && Number(h.quantity) > 0) {
            slList.push({
              userId: String(portfolio.userId),
              symbol: h.symbol,
              instrument_token: h.instrument_token || null,
              sl: Number(h.sl),
              quantity: Number(h.quantity),
            });
          }
        }
      }
      cachedSlHoldings = slList;
      cacheLastLoadedAt = Date.now();
    } catch (err) {
      console.error('[PaperMatcher] Cache refresh error:', err.message);
    } finally {
      cacheRefreshPromise = null;
    }
  })();

  return cacheRefreshPromise;
};

export const determineTriggerCondition = ({ type, orderType, price, currentLtp }) => {
  const normalizedType = String(orderType || 'MARKET').toUpperCase();
  if (normalizedType === 'MARKET') return '';

  const side = String(type || 'BUY').toUpperCase();
  const limitPrice = Number(price) || 0;
  const ltp = Number(currentLtp) || 0;

  if (side === 'BUY') {
    if (normalizedType === 'SL' || normalizedType === 'SL-M') return 'GTE';
    // LIMIT BUY above current market price acts as a breakout entry trigger
    if (ltp > 0 && limitPrice > ltp) return 'GTE';
    return 'LTE';
  }

  // SELL
  if (normalizedType === 'SL' || normalizedType === 'SL-M') return 'LTE';
  if (ltp > 0 && limitPrice < ltp) return 'LTE';
  return 'GTE';
};

export const isPriceTriggered = ({ ltp, targetPrice, condition }) => {
  const px = Number(ltp);
  const target = Number(targetPrice);
  if (!Number.isFinite(px) || px <= 0 || !Number.isFinite(target) || target <= 0) {
    return false;
  }
  if (condition === 'GTE') return px >= target;
  if (condition === 'LTE') return px <= target;
  return false;
};

export const placeSandboxOrder = async (orderPayload, userId) => {
  const { token: sandboxToken, error: tokenError, status: tokenStatus } = await getValidSandboxToken(userId);
  if (!sandboxToken) {
    const err = new Error(tokenError);
    err.statusCode = tokenStatus;
    throw err;
  }
  if (!orderPayload.instrument_token) {
    const err = new Error('Unable to place sandbox order: Missing instrument_token.');
    err.statusCode = 400;
    throw err;
  }

  const normalizedOrderType = String(orderPayload.order_type || 'MARKET').toUpperCase();
  const body = {
    quantity: Number(orderPayload.quantity),
    product: orderPayload.product || 'D',
    validity: orderPayload.validity || 'DAY',
    price: Number(orderPayload.price) || 0,
    tag: orderPayload.tag || 'paper-trade',
    instrument_token: orderPayload.instrument_token,
    order_type: normalizedOrderType,
    transaction_type: orderPayload.transaction_type,
    disclosed_quantity: Number(orderPayload.disclosed_quantity) || 0,
    trigger_price: Number(orderPayload.trigger_price) || 0,
    is_amo: orderPayload.is_amo ?? false,
    slice: orderPayload.slice ?? false,
  };

  if (body.order_type === 'MARKET' || body.order_type === 'SL-M') {
    body.price = 0;
  }
  if (body.order_type !== 'SL' && body.order_type !== 'SL-M') {
    body.trigger_price = 0;
  }

  const url = `${SANDBOX_BASE}/v3/order/place`;
  console.log(`[PaperTrade Sandbox] POST ${url}`, JSON.stringify(body));

  const resp = await axios.post(url, body, { headers: sandboxHeaders(sandboxToken) });
  return resp.data;
};

export const placeAccompanyingSandboxSL = async (trade, userId) => {
  if (trade.type !== 'BUY' || !(Number(trade.slPrice) > 0) || !trade.instrument_token) {
    return [];
  }

  try {
    const slResp = await placeSandboxOrder(
      {
        instrument_token: trade.instrument_token,
        quantity: trade.quantity,
        product: 'D',
        validity: 'DAY',
        price: Number(trade.slPrice),
        trigger_price: Number(trade.slPrice),
        order_type: 'SL',
        transaction_type: 'SELL',
        tag: 'paper-sl',
      },
      userId
    );
    return slResp?.data?.order_ids || [];
  } catch (err) {
    console.warn(
      `[PaperTrade Sandbox] Accompanying SL placement failed for ${trade.symbol}:`,
      err.response?.data || err.message
    );
    return [];
  }
};

export const applyTradeToPortfolio = (portfolio, { symbol, instrument_token, quantity, price, type, sl }) => {
  const qty = Number(quantity);
  const execPrice = Number(price);
  const totalCost = qty * execPrice;

  if (!portfolio.holdings) portfolio.holdings = [];

  if (type === 'BUY') {
    if (portfolio.capital < totalCost) {
      const err = new Error('Insufficient funds');
      err.statusCode = 400;
      throw err;
    }

    portfolio.capital -= totalCost;
    const idx = portfolio.holdings.findIndex((h) => h.symbol === symbol);

    if (idx !== -1) {
      const existing = portfolio.holdings[idx];
      const totalQty = existing.quantity + qty;
      const totalInvested = existing.quantity * existing.avgPrice + totalCost;
      portfolio.holdings[idx] = {
        ...existing,
        instrument_token: existing.instrument_token || instrument_token || null,
        quantity: totalQty,
        avgPrice: totalInvested / totalQty,
        invested: totalInvested,
        ltp: execPrice,
        currentValue: totalQty * execPrice,
        pnl: totalQty * execPrice - totalInvested,
        pnlPercentage: totalInvested > 0 ? ((totalQty * execPrice - totalInvested) / totalInvested) * 100 : 0,
        sl: sl !== undefined && sl !== null && Number(sl) > 0 ? Number(sl) : existing.sl || 0,
      };
    } else {
      portfolio.holdings.push({
        symbol,
        instrument_token: instrument_token || null,
        quantity: qty,
        avgPrice: execPrice,
        invested: totalCost,
        ltp: execPrice,
        currentValue: totalCost,
        pnl: 0,
        pnlPercentage: 0,
        sl: Number(sl) || 0,
      });
    }
    return portfolio;
  }

  if (type === 'SELL') {
    const idx = portfolio.holdings.findIndex((h) => h.symbol === symbol);
    if (idx === -1) {
      const err = new Error('Holding not found for this symbol');
      err.statusCode = 400;
      throw err;
    }

    const existing = portfolio.holdings[idx];
    if (existing.quantity < qty) {
      const err = new Error(`Insufficient quantity. You have ${existing.quantity}, trying to sell ${qty}`);
      err.statusCode = 400;
      throw err;
    }

    const saleValue = qty * execPrice;
    const avgBuyPrice = existing.avgPrice;
    portfolio.capital += saleValue;

    const remainingQty = existing.quantity - qty;
    if (remainingQty === 0) {
      portfolio.holdings.splice(idx, 1);
    } else {
      portfolio.holdings[idx] = {
        ...existing,
        quantity: remainingQty,
        invested: remainingQty * avgBuyPrice,
        ltp: execPrice,
        currentValue: remainingQty * execPrice,
        pnl: remainingQty * execPrice - remainingQty * avgBuyPrice,
        pnlPercentage: avgBuyPrice > 0 ? ((execPrice - avgBuyPrice) / avgBuyPrice) * 100 : 0,
      };
    }
    return portfolio;
  }

  const err = new Error(`Unsupported trade type: ${type}`);
  err.statusCode = 400;
  throw err;
};

export const loadOrCreatePortfolio = async (userId) => {
  const raw = await dbWrapper.getPaperPortfolio(userId);
  if (!raw) return { userId: String(userId), capital: 1000000, holdings: [] };
  const plain = toPlain(raw);
  if (!plain.holdings) plain.holdings = [];
  return plain;
};

export const executePendingTrade = async (tradeInput, fillPrice) => {
  const tradeId = getRecordId(tradeInput);
  if (!tradeId || inFlightTradeIds.has(tradeId)) return null;

  inFlightTradeIds.add(tradeId);
  try {
    const freshRaw = await dbWrapper.getPaperTradeById(tradeId);
    const fresh = toPlain(freshRaw);
    if (!fresh || fresh.status !== 'PENDING') return null;

    const portfolio = await loadOrCreatePortfolio(fresh.userId);
    try {
      applyTradeToPortfolio(portfolio, {
        symbol: fresh.symbol,
        instrument_token: fresh.instrument_token,
        quantity: fresh.quantity,
        price: fillPrice,
        type: fresh.type,
        sl: fresh.slPrice,
      });
    } catch (portfolioErr) {
      await dbWrapper.updatePaperTrade(tradeId, {
        status: 'REJECTED',
        rejectionReason: portfolioErr.message,
      });
      invalidatePaperMatcherCache();
      console.warn(`[PaperMatcher] Pending order ${tradeId} (${fresh.symbol}) rejected on fill: ${portfolioErr.message}`);
      return null;
    }

    await dbWrapper.upsertPaperPortfolio(fresh.userId, {
      capital: portfolio.capital,
      holdings: portfolio.holdings,
    });

    const slSandboxOrderIds = await placeAccompanyingSandboxSL(fresh, fresh.userId);
    const updatedTrade = await dbWrapper.updatePaperTrade(tradeId, {
      status: 'EXECUTED',
      price: Number(fillPrice),
      executedAt: new Date(),
      slSandboxOrderIds,
    });

    invalidatePaperMatcherCache();
    console.log(
      `[PaperMatcher] Filled PENDING ${fresh.type} ${fresh.quantity} ${fresh.symbol} @ ₹${fillPrice}` +
        (fresh.slPrice > 0 ? ` (SL armed @ ₹${fresh.slPrice})` : '')
    );
    return toPlain(updatedTrade);
  } finally {
    inFlightTradeIds.delete(tradeId);
  }
};

const triggerStopLossForHolding = async (userId, symbol, ltp) => {
  const lockKey = `${userId}:${symbol}`;
  if (inFlightSlKeys.has(lockKey)) return null;

  inFlightSlKeys.add(lockKey);
  try {
    const portfolio = await loadOrCreatePortfolio(userId);
    const holding = (portfolio.holdings || []).find((h) => h.symbol === symbol);
    if (!holding || !(Number(holding.sl) > 0) || !(ltp <= Number(holding.sl))) {
      return null;
    }

    let instrumentToken = holding.instrument_token;
    if (!instrumentToken) {
      const inst = await dbWrapper.getInstrumentBySymbol(symbol);
      instrumentToken = inst?.instrument_key || null;
    }

    let sandboxOrderIds = [];
    if (instrumentToken) {
      try {
        const resp = await placeSandboxOrder(
          {
            instrument_token: instrumentToken,
            quantity: holding.quantity,
            product: 'D',
            validity: 'DAY',
            price: 0,
            order_type: 'MARKET',
            transaction_type: 'SELL',
            tag: 'paper-sl-exit',
          },
          userId
        );
        sandboxOrderIds = resp?.data?.order_ids || [];
      } catch (err) {
        console.warn(`[PaperMatcher] Sandbox SL exit mirror failed for ${symbol}:`, err.message);
      }
    }

    applyTradeToPortfolio(portfolio, {
      symbol,
      instrument_token: instrumentToken,
      quantity: holding.quantity,
      price: ltp,
      type: 'SELL',
    });

    await dbWrapper.upsertPaperPortfolio(userId, {
      capital: portfolio.capital,
      holdings: portfolio.holdings,
    });

    const slTrade = await dbWrapper.savePaperTrade({
      userId,
      symbol,
      instrument_token: instrumentToken,
      quantity: holding.quantity,
      price: Number(ltp),
      triggerPrice: Number(holding.sl),
      orderType: 'SL-M',
      type: 'SELL',
      slPrice: Number(holding.sl),
      slStrategy: 'AUTO_SL',
      sandboxOrderIds,
      status: 'EXECUTED',
      executedAt: new Date(),
      timestamp: new Date(),
    });

    invalidatePaperMatcherCache();
    console.log(`[PaperMatcher] Auto-SL exit triggered for ${symbol} (${holding.quantity} qty) @ ₹${ltp} (SL ₹${holding.sl})`);
    return toPlain(slTrade);
  } finally {
    inFlightSlKeys.delete(lockKey);
  }
};

export const processLiveTickForPaperOrders = async (instrumentKey, ltp) => {
  const px = Number(ltp);
  if (!instrumentKey || !Number.isFinite(px) || px <= 0) return;

  await refreshMatcherCache();
  if (cachedPendingTrades.length === 0 && cachedSlHoldings.length === 0) return;

  const matchingPending = cachedPendingTrades.filter((t) => t.instrument_token === instrumentKey);
  for (const trade of matchingPending) {
    const target = Number(trade.triggerPrice) > 0 ? Number(trade.triggerPrice) : Number(trade.price);
    const condition = trade.triggerCondition || determineTriggerCondition({
      type: trade.type,
      orderType: trade.orderType,
      price: trade.price,
      currentLtp: 0,
    });

    if (isPriceTriggered({ ltp: px, targetPrice: target, condition })) {
      await executePendingTrade(trade, px);
    }
  }

  const matchingSl = cachedSlHoldings.filter((h) => h.instrument_token === instrumentKey && px <= h.sl);
  for (const h of matchingSl) {
    await triggerStopLossForHolding(h.userId, h.symbol, px);
  }
};

export const evaluatePaperOrdersForUser = async (userId, pricesMap = {}) => {
  const userIdStr = String(userId);
  const [pendingTrades, portfolio] = await Promise.all([
    dbWrapper.getPendingPaperTrades(userIdStr),
    loadOrCreatePortfolio(userIdStr),
  ]);

  const slHoldings = (portfolio.holdings || []).filter((h) => Number(h.sl) > 0 && Number(h.quantity) > 0);
  if (pendingTrades.length === 0 && slHoldings.length === 0) {
    return { executedTrades: [], portfolio, orders: (await dbWrapper.getPaperTrades(userIdStr)).map(toPlain) };
  }

  // Resolve any missing prices from Upstox public v2 quote API if caller didn't supply them
  const resolvedPrices = { ...pricesMap };
  const keysToFetch = new Set();

  for (const rawTrade of pendingTrades) {
    const t = toPlain(rawTrade);
    const hasPrice = resolvedPrices[t.symbol] > 0 || (t.instrument_token && resolvedPrices[t.instrument_token] > 0);
    if (!hasPrice && t.instrument_token) keysToFetch.add(t.instrument_token);
  }
  for (const h of slHoldings) {
    const hasPrice = resolvedPrices[h.symbol] > 0 || (h.instrument_token && resolvedPrices[h.instrument_token] > 0);
    if (!hasPrice && h.instrument_token) keysToFetch.add(h.instrument_token);
  }

  const analyticsToken = process.env.UPSTOXS_ANALYTICS_TOKEN;
  if (keysToFetch.size > 0 && analyticsToken) {
    try {
      const keysParam = Array.from(keysToFetch).join(',');
      const resp = await axios.get(
        `https://api.upstox.com/v2/market-quote/ltp?instrument_key=${encodeURIComponent(keysParam)}`,
        { headers: { Authorization: `Bearer ${analyticsToken}`, Accept: 'application/json' } }
      );
      if (resp.data?.status === 'success' && resp.data?.data) {
        for (const [k, v] of Object.entries(resp.data.data)) {
          const sym = k.split(':')[1];
          if (v?.last_price > 0) {
            if (sym) resolvedPrices[sym] = v.last_price;
            if (v.instrument_token) resolvedPrices[v.instrument_token] = v.last_price;
          }
        }
      }
    } catch (err) {
      console.warn('[PaperMatcher] LTP quote fallback failed:', err.message);
    }
  }

  const executedTrades = [];

  for (const rawTrade of pendingTrades) {
    const t = toPlain(rawTrade);
    const px = Number(resolvedPrices[t.instrument_token] || resolvedPrices[t.symbol] || 0);
    if (!(px > 0)) continue;

    const target = Number(t.triggerPrice) > 0 ? Number(t.triggerPrice) : Number(t.price);
    const condition = t.triggerCondition || determineTriggerCondition({
      type: t.type,
      orderType: t.orderType,
      price: t.price,
      currentLtp: 0,
    });

    if (isPriceTriggered({ ltp: px, targetPrice: target, condition })) {
      const filled = await executePendingTrade(t, px);
      if (filled) executedTrades.push(filled);
    }
  }

  for (const h of slHoldings) {
    const px = Number(resolvedPrices[h.instrument_token] || resolvedPrices[h.symbol] || 0);
    if (!(px > 0)) continue;
    if (px <= Number(h.sl)) {
      const exited = await triggerStopLossForHolding(userIdStr, h.symbol, px);
      if (exited) executedTrades.push(exited);
    }
  }

  const [latestPortfolio, latestOrders] = await Promise.all([
    loadOrCreatePortfolio(userIdStr),
    dbWrapper.getPaperTrades(userIdStr),
  ]);

  return {
    executedTrades,
    portfolio: latestPortfolio,
    orders: (latestOrders || []).map(toPlain),
  };
};
