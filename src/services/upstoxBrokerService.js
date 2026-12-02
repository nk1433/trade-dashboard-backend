import axios from 'axios';
import { SANDBOX_BASE, sandboxHeaders, getValidSandboxToken } from '../utils/sandboxTokenHelper.js';

export const PROD_BASE = 'https://api.upstox.com';

/**
 * Resolve base URL and auth headers for Upstox V3 broker calls.
 * Defaults to SANDBOX so all order payloads/endpoints match Production 1:1.
 */
export const resolveBrokerContext = async (userId, { tradingMode = 'SANDBOX', prodToken = null } = {}) => {
  const mode = String(tradingMode || 'SANDBOX').toUpperCase();

  if (mode === 'PRODUCTION') {
    const token = prodToken || process.env.UPSTOX_PROD_ACCESS_TOKEN || '';
    if (!token) {
      const err = new Error('Upstox Production access token is not configured.');
      err.statusCode = 401;
      throw err;
    }
    return {
      mode: 'PRODUCTION',
      baseUrl: PROD_BASE,
      headers: sandboxHeaders(token),
    };
  }

  const { token: sandboxToken, error: tokenError, status: tokenStatus } = await getValidSandboxToken(userId);
  if (!sandboxToken) {
    const err = new Error(tokenError);
    err.statusCode = tokenStatus || 401;
    throw err;
  }

  return {
    mode: 'SANDBOX',
    baseUrl: SANDBOX_BASE,
    headers: sandboxHeaders(sandboxToken),
  };
};

/**
 * Compute NSE 0.05-tick-rounded trigger and limit prices for a SELL SL order.
 * Upstox requires trigger_price > price (limit price) for SELL SL orders.
 */
export const computeSellSlPrices = (slPrice) => {
  const roundTick = (val) => Math.round(val * 20) / 20;
  const triggerPrice = roundTick(Number(slPrice));
  let limitPrice = roundTick(triggerPrice * 0.995);
  if (limitPrice >= triggerPrice) {
    limitPrice = roundTick(Math.max(0.05, triggerPrice - 0.05));
  }
  return { triggerPrice, limitPrice };
};

export const placeBrokerOrder = async (orderPayload, userId, options = {}) => {
  if (!orderPayload?.instrument_token) {
    const err = new Error('Unable to place order: Missing instrument_token.');
    err.statusCode = 400;
    throw err;
  }

  const { mode, baseUrl, headers } = await resolveBrokerContext(userId, options);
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

  const url = `${baseUrl}/v3/order/place`;
  console.log(`[UpstoxBroker:${mode}] POST ${url}`, JSON.stringify(body));

  const resp = await axios.post(url, body, { headers });
  return resp.data;
};

export const modifyBrokerOrder = async (modifyPayload, userId, options = {}) => {
  if (!modifyPayload?.order_id) {
    const err = new Error('Missing order_id');
    err.statusCode = 400;
    throw err;
  }

  const { mode, baseUrl, headers } = await resolveBrokerContext(userId, options);
  const normalizedOrderType = String(modifyPayload.order_type || 'LIMIT').toUpperCase();

  const body = {
    order_id: modifyPayload.order_id,
    quantity: Number(modifyPayload.quantity),
    order_type: normalizedOrderType,
    validity: modifyPayload.validity || 'DAY',
    price: Number(modifyPayload.price) || 0,
    trigger_price: Number(modifyPayload.trigger_price) || 0,
    disclosed_quantity: Number(modifyPayload.disclosed_quantity) || 0,
  };

  if (body.order_type === 'MARKET' || body.order_type === 'SL-M') {
    body.price = 0;
  }
  if (body.order_type !== 'SL' && body.order_type !== 'SL-M') {
    body.trigger_price = 0;
  }

  const url = `${baseUrl}/v3/order/modify`;
  console.log(`[UpstoxBroker:${mode}] PUT ${url}`, JSON.stringify(body));

  const resp = await axios.put(url, body, { headers });
  return resp.data;
};

export const cancelBrokerOrder = async (orderId, userId, options = {}) => {
  if (!orderId) {
    const err = new Error('Missing order_id');
    err.statusCode = 400;
    throw err;
  }

  const { mode, baseUrl, headers } = await resolveBrokerContext(userId, options);
  const url = `${baseUrl}/v3/order/cancel?order_id=${encodeURIComponent(orderId)}`;
  console.log(`[UpstoxBroker:${mode}] DELETE ${url}`);

  const resp = await axios.delete(url, { headers });
  return resp.data;
};

export const getBrokerOrderBook = async (userId, options = {}) => {
  const { baseUrl, headers } = await resolveBrokerContext(userId, options);
  const resp = await axios.get(`${baseUrl}/v2/order/retrieve-all`, { headers });
  return resp.data?.data || [];
};

export const findActiveSellSlOrder = async (symbol, userId, options = {}) => {
  const orders = await getBrokerOrderBook(userId, options);
  return orders.find(
    (o) =>
      o.trading_symbol === symbol &&
      o.transaction_type === 'SELL' &&
      (o.order_type === 'SL' || o.order_type === 'SL-M') &&
      !(
        o.status?.toLowerCase() === 'complete' ||
        o.status?.toLowerCase() === 'filled' ||
        o.status?.toLowerCase() === 'rejected' ||
        o.status?.toLowerCase() === 'cancelled'
      )
  );
};
