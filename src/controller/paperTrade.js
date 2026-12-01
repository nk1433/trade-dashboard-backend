import dbWrapper from '../utils/dbWrapper.js';
import axios from 'axios';
import { SANDBOX_BASE, sandboxHeaders, getValidSandboxToken } from '../utils/sandboxTokenHelper.js';
import {
    placeSandboxOrder,
    placeAccompanyingSandboxSL,
    determineTriggerCondition,
    applyTradeToPortfolio,
    loadOrCreatePortfolio,
    evaluatePaperOrdersForUser,
    invalidatePaperMatcherCache,
} from '../services/paperExecutionService.js';

export const placeOrder = async (req, res) => {
    try {
        const {
            userId, symbol, quantity, price, type, sl, slPrice,
            riskAmount, riskPercentage, slStrategy, slPercentage,
            instrument_token, product, validity, order_type, disclosed_quantity,
            trigger_price, is_amo, slice, tag, currentLtp,
        } = req.body;

        if (!userId || !symbol || !quantity || !type) {
            return res.status(400).json({ status: 'error', error: 'Missing required fields' });
        }

        const normalizedOrderType = String(order_type || 'MARKET').toUpperCase();
        const effectiveSl = Number(slPrice || sl || 0);
        const effectivePrice = Number(price) || 0;
        const effectiveTriggerPrice = Number(trigger_price) || 0;

        if (normalizedOrderType === 'MARKET' && !(effectivePrice > 0)) {
            return res.status(400).json({ status: 'error', error: 'Missing execution price for MARKET order' });
        }
        if (normalizedOrderType === 'LIMIT' && !(effectivePrice > 0)) {
            return res.status(400).json({ status: 'error', error: 'Valid limit price is required for LIMIT orders' });
        }
        if ((normalizedOrderType === 'SL' || normalizedOrderType === 'SL-M') && !(effectiveTriggerPrice > 0)) {
            return res.status(400).json({ status: 'error', error: 'Valid trigger price is required for SL orders' });
        }

        // 1. Resolve Instrument Key / Token
        let resolvedInstrumentToken = instrument_token;
        if (!resolvedInstrumentToken) {
            const inst = await dbWrapper.getInstrumentBySymbol(symbol);
            if (inst && inst.instrument_key) {
                resolvedInstrumentToken = inst.instrument_key;
            }
        }

        if (!resolvedInstrumentToken) {
            return res.status(400).json({
                status: 'error',
                error: `Unable to resolve instrument token for symbol ${symbol}. Please ensure it exists in the universe database.`
            });
        }

        // 2. Validate portfolio capacity before mirroring to Sandbox
        const portfolio = await loadOrCreatePortfolio(userId);
        const validationPrice = normalizedOrderType === 'SL-M' ? effectiveTriggerPrice : effectivePrice;
        const qtyNum = Number(quantity);

        if (type === 'BUY' && portfolio.capital < qtyNum * validationPrice) {
            return res.status(400).json({ status: 'error', error: 'Insufficient funds' });
        }
        if (type === 'SELL') {
            const existingHolding = (portfolio.holdings || []).find(h => h.symbol === symbol);
            if (!existingHolding) {
                return res.status(400).json({ status: 'error', error: 'Holding not found for this symbol' });
            }
            if (existingHolding.quantity < qtyNum) {
                return res.status(400).json({
                    status: 'error',
                    error: `Insufficient quantity. You have ${existingHolding.quantity}, trying to sell ${qtyNum}`
                });
            }
        }

        // 3. Mirror Entry Order to Upstox Sandbox synchronously
        const authUserId = req.user?.id || req.user?.userId || userId;
        let sandboxResult = null;
        try {
            sandboxResult = await placeSandboxOrder({
                instrument_token: resolvedInstrumentToken,
                quantity: qtyNum,
                product,
                validity,
                price: normalizedOrderType === 'SL' && !(effectivePrice > 0) ? effectiveTriggerPrice : effectivePrice,
                tag,
                order_type: normalizedOrderType,
                transaction_type: type,
                disclosed_quantity,
                trigger_price: effectiveTriggerPrice,
                is_amo,
                slice,
            }, authUserId);
        } catch (sandboxError) {
            console.error('[PaperTrade Sandbox] Place order failed:', sandboxError.response?.data || sandboxError.message);
            const status = sandboxError.response?.status || sandboxError.statusCode || 400;
            const apiError = sandboxError.response?.data || { error: sandboxError.message };
            const errorMsg = apiError.errors?.[0]?.message || apiError.message || JSON.stringify(apiError);
            return res.status(status).json({
                status: 'error',
                error: `Sandbox Order Failed: ${errorMsg}`
            });
        }

        const sandboxOrderIds = sandboxResult?.data?.order_ids || [];

        // 4. For LIMIT / SL / SL-M orders, save as PENDING until live LTP reaches trigger/limit price
        if (normalizedOrderType !== 'MARKET') {
            const triggerCondition = determineTriggerCondition({
                type,
                orderType: normalizedOrderType,
                price: validationPrice,
                currentLtp,
            });

            const pendingTrade = await dbWrapper.savePaperTrade({
                userId,
                symbol,
                instrument_token: resolvedInstrumentToken,
                quantity: qtyNum,
                price: normalizedOrderType === 'SL' && !(effectivePrice > 0) ? effectiveTriggerPrice : validationPrice,
                triggerPrice: effectiveTriggerPrice,
                orderType: normalizedOrderType,
                triggerCondition,
                type,
                slPrice: effectiveSl,
                riskAmount: riskAmount || 0,
                riskPercentage: riskPercentage || 0,
                slStrategy: slStrategy || '',
                slPercentage: slPercentage || 0,
                sandboxOrderIds,
                slSandboxOrderIds: [],
                status: 'PENDING',
                timestamp: new Date(),
            });

            invalidatePaperMatcherCache();
            return res.status(200).json({
                status: 'success',
                data: { trade: pendingTrade, portfolio, pending: true }
            });
        }

        // 5. MARKET orders execute immediately into PaperPortfolio + arm accompanying Sandbox SL
        applyTradeToPortfolio(portfolio, {
            symbol,
            instrument_token: resolvedInstrumentToken,
            quantity: qtyNum,
            price: effectivePrice,
            type,
            sl: effectiveSl,
        });

        await dbWrapper.upsertPaperPortfolio(userId, {
            capital: portfolio.capital,
            holdings: portfolio.holdings
        });

        const finalHolding = (portfolio.holdings || []).find((h) => h.symbol === symbol);
        const totalHoldingQty = finalHolding ? finalHolding.quantity : qtyNum;

        let slSandboxOrderIds = [];
        if (type === 'BUY' && effectiveSl > 0 && resolvedInstrumentToken) {
            const { token: sandboxToken } = await getValidSandboxToken(authUserId);
            if (sandboxToken) {
                try {
                    const orderBookResp = await axios.get(
                        `${SANDBOX_BASE}/v2/order/retrieve-all`,
                        { headers: sandboxHeaders(sandboxToken) }
                    );
                    const orders = orderBookResp.data?.data || [];
                    const activeSLOrder = orders.find(o =>
                        o.trading_symbol === symbol &&
                        o.transaction_type === 'SELL' &&
                        (o.order_type === 'SL' || o.order_type === 'SL-M') &&
                        !(o.status?.toLowerCase() === 'complete' ||
                            o.status?.toLowerCase() === 'filled' ||
                            o.status?.toLowerCase() === 'rejected' ||
                            o.status?.toLowerCase() === 'cancelled')
                    );

                    if (activeSLOrder) {
                        console.log(`[PaperTrade Sandbox] Existing active SL order ${activeSLOrder.order_id} found for ${symbol}. Updating exit quantity to ${totalHoldingQty} and SL to ₹${effectiveSl}`);
                        const modifyBody = {
                            order_id: activeSLOrder.order_id,
                            quantity: totalHoldingQty,
                            order_type: 'SL',
                            validity: 'DAY',
                            price: Number(effectiveSl),
                            trigger_price: Number(effectiveSl),
                            disclosed_quantity: 0
                        };
                        const modifyResp = await axios.put(
                            `${SANDBOX_BASE}/v3/order/modify`,
                            modifyBody,
                            { headers: sandboxHeaders(sandboxToken) }
                        );
                        slSandboxOrderIds = [activeSLOrder.order_id];
                    } else {
                        slSandboxOrderIds = await placeAccompanyingSandboxSL({
                            type,
                            symbol,
                            instrument_token: resolvedInstrumentToken,
                            quantity: totalHoldingQty,
                            slPrice: effectiveSl,
                        }, authUserId);
                    }
                } catch (sbErr) {
                    console.warn(`[PaperTrade Sandbox] Failed to sync accompanying SL order for ${symbol}:`, sbErr.response?.data || sbErr.message);
                }
            }
        }

        const trade = await dbWrapper.savePaperTrade({
            userId,
            symbol,
            instrument_token: resolvedInstrumentToken,
            quantity: qtyNum,
            price: effectivePrice,
            triggerPrice: 0,
            orderType: 'MARKET',
            triggerCondition: '',
            type,
            slPrice: effectiveSl,
            riskAmount: riskAmount || 0,
            riskPercentage: riskPercentage || 0,
            slStrategy: slStrategy || '',
            slPercentage: slPercentage || 0,
            sandboxOrderIds,
            slSandboxOrderIds,
            status: 'EXECUTED',
            executedAt: new Date(),
            timestamp: new Date()
        });

        invalidatePaperMatcherCache();
        res.status(200).json({ status: 'success', data: { trade, portfolio, pending: false } });

    } catch (error) {
        console.error('Error placing paper order:', error);
        res.status(error.statusCode || 500).json({ status: 'error', error: error.message });
    }
};

export const getPortfolio = async (req, res) => {
    try {
        const { userId } = req.query;
        if (!userId) {
            return res.status(400).json({ status: 'error', error: 'Missing userId' });
        }

        let portfolio = await dbWrapper.getPaperPortfolio(userId);
        if (!portfolio) {
            // Return default if not found
            portfolio = { capital: 1000000, holdings: [] };
        } else {
            if (portfolio.toJSON) portfolio = portfolio.toJSON();
            else if (portfolio.toObject) portfolio = portfolio.toObject();
        }

        try {
            // Update LTP from Stats
            const stats = await dbWrapper.getAllInstrument52WeekStats();
            const priceMap = new Map();
            if (stats && Array.isArray(stats)) {
                stats.forEach(s => {
                    const data = s.dataValues || s;
                    if (data.tradingsymbol && data.lastPrice) {
                        priceMap.set(data.tradingsymbol, parseFloat(data.lastPrice));
                    }
                });
            }

            if (portfolio.holdings && Array.isArray(portfolio.holdings)) {
                portfolio.holdings = portfolio.holdings.map(h => {
                    const currentLtp = priceMap.get(h.symbol) || h.ltp;
                    if (currentLtp) {
                        const ltp = parseFloat(currentLtp);
                        const quantity = h.quantity;
                        const avgPrice = h.avgPrice;
                        // Recalculate values
                        const currentValue = quantity * ltp;
                        // Invested could be calculated or taken from DB. 
                        // To be consistent with placeOrder: invested = quantity * avgPrice
                        // But let's respect existing field if avgPrice integrity is maintained.
                        // Actually, placeOrder updates 'invested' field.
                        const invested = h.invested || (quantity * avgPrice);
                        const pnl = currentValue - invested;
                        const pnlPercentage = invested > 0 ? (pnl / invested) * 100 : 0;

                        return {
                            ...h,
                            ltp,
                            currentValue,
                            pnl,
                            pnlPercentage
                        };
                    }
                    return h;
                });
            }
        } catch (innerError) {
            console.error('Error updating portfolio LTPs:', innerError);
            // Non-fatal, return portfolio as is
        }

        res.status(200).json({ status: 'success', data: portfolio });
    } catch (error) {
        console.error('Error fetching portfolio:', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
};

export const getTrades = async (req, res) => {
    try {
        const { userId } = req.query;
        if (!userId) {
            return res.status(400).json({ status: 'error', error: 'Missing userId' });
        }

        const trades = await dbWrapper.getPaperTrades(userId);
        res.status(200).json({ status: 'success', data: trades });
    } catch (error) {
        console.error('Error fetching trades:', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
};

export const updateHolding = async (req, res) => {
    try {
        const { userId, symbol, sl, note } = req.body;

        if (!userId || !symbol) {
            return res.status(400).json({ status: 'error', error: 'Missing required fields' });
        }

        let portfolio = await dbWrapper.getPaperPortfolio(userId);
        if (!portfolio || !portfolio.holdings) {
            return res.status(404).json({ status: 'error', error: 'Portfolio not found' });
        }

        if (portfolio.toJSON) portfolio = portfolio.toJSON();
        else if (portfolio.toObject) portfolio = portfolio.toObject();

        const holdingIndex = portfolio.holdings.findIndex(h => h.symbol === symbol);
        if (holdingIndex === -1) {
            return res.status(404).json({ status: 'error', error: 'Holding not found' });
        }

        // Update fields if provided
        if (sl !== undefined) {
            portfolio.holdings[holdingIndex].sl = sl;
        }
        if (note !== undefined) {
            portfolio.holdings[holdingIndex].note = String(note);
        }

        // ── Modify Sandbox Stop-Loss Order if configured ─────────────────────
        const authUserId = req.user?.id || req.user?.userId || userId;
        const { token: sandboxToken } = await getValidSandboxToken(authUserId);
        if (sandboxToken && sl !== undefined) {
            try {
                // 1. Get sandbox order book
                const orderBookResp = await axios.get(
                    `${SANDBOX_BASE}/v2/order/retrieve-all`,
                    { headers: sandboxHeaders(sandboxToken) }
                );

                const orders = orderBookResp.data?.data || [];
                // 2. Find active stop loss order for this symbol
                const activeSLOrder = orders.find(o =>
                    o.trading_symbol === symbol &&
                    o.transaction_type === 'SELL' &&
                    (o.order_type === 'SL' || o.order_type === 'SL-M') &&
                    !(o.status?.toLowerCase() === 'complete' ||
                        o.status?.toLowerCase() === 'filled' ||
                        o.status?.toLowerCase() === 'rejected' ||
                        o.status?.toLowerCase() === 'cancelled')
                );

                if (activeSLOrder) {
                    console.log(`[PaperTrade Sandbox] Found active stop loss order ${activeSLOrder.order_id} for ${symbol}. Modifying to breakeven price: ${sl}`);

                    const modifyBody = {
                        order_id: activeSLOrder.order_id,
                        quantity: portfolio.holdings[holdingIndex].quantity || activeSLOrder.quantity,
                        order_type: 'SL', // Set to SL (Stop Loss Limit)
                        validity: 'DAY',
                        price: Number(sl),         // Limit price = Breakeven price
                        trigger_price: Number(sl), // Trigger price = Breakeven price
                        disclosed_quantity: 0
                    };

                    const modifyResp = await axios.put(
                        `${SANDBOX_BASE}/v3/order/modify`,
                        modifyBody,
                        { headers: sandboxHeaders(sandboxToken) }
                    );
                    console.log(`[PaperTrade Sandbox] SL order modified successfully:`, modifyResp.data);
                } else {
                    console.log(`[PaperTrade Sandbox] No active stop-loss order found for ${symbol} — placing new SL order.`);
                    const holding = portfolio.holdings[holdingIndex];
                    let instrumentToken = holding.instrument_token;
                    if (!instrumentToken) {
                        const inst = await dbWrapper.getInstrumentBySymbol(symbol);
                        instrumentToken = inst?.instrument_key || null;
                    }
                    if (instrumentToken && Number(sl) > 0) {
                        await placeAccompanyingSandboxSL({
                            type: 'BUY',
                            symbol,
                            instrument_token: instrumentToken,
                            quantity: holding.quantity,
                            slPrice: Number(sl),
                        }, authUserId);
                    }
                }
            } catch (sandboxError) {
                console.error(`[PaperTrade Sandbox] Failed to modify SL order on sandbox:`, sandboxError.response?.data || sandboxError.message);
            }
        }

        // Save Portfolio via wrapper
        await dbWrapper.upsertPaperPortfolio(userId, {
            capital: portfolio.capital,
            holdings: portfolio.holdings
        });
        invalidatePaperMatcherCache();

        res.status(200).json({ status: 'success', data: portfolio });

    } catch (error) {
        console.error('Error updating holding:', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
};

// ── Modify Order (sandbox only) ───────────────────────────────────────────────
export const modifyOrder = async (req, res) => {
    try {
        const authUserId = req.user?.id || req.user?.userId;
        const { token: sandboxToken, error: tokenError, status: tokenStatus } = await getValidSandboxToken(authUserId);
        if (!sandboxToken) {
            return res.status(tokenStatus).json({ status: 'error', error: tokenError });
        }

        const { order_id, quantity, order_type, validity, price, trigger_price, disclosed_quantity } = req.body;

        if (!order_id) {
            return res.status(400).json({ status: 'error', error: 'Missing order_id' });
        }

        const body = {
            order_id,
            quantity,
            order_type,
            validity: validity || 'DAY',
            price: price ?? 0,
            trigger_price: trigger_price ?? 0,
            disclosed_quantity: disclosed_quantity ?? 0,
        };

        const resp = await axios.put(
            `${SANDBOX_BASE}/v3/order/modify`,
            body,
            { headers: sandboxHeaders(sandboxToken) }
        );

        console.log('[PaperTrade Sandbox] Order modified:', order_id, resp.data);
        res.status(resp.status).json({ ...resp.data, _sandbox: true });
    } catch (error) {
        console.error('[PaperTrade Sandbox] Modify order failed:', error.response?.data || error.message);
        const status = error.response?.status || 500;
        const message = error.response?.data || { error: 'Internal server error' };
        res.status(status).json(message);
    }
};

export const cancelPendingOrder = async (req, res) => {
    try {
        const { id } = req.params;
        const trade = await dbWrapper.getPaperTradeById(id);
        if (!trade) {
            return res.status(404).json({ status: 'error', error: 'Order not found' });
        }
        if (trade.status !== 'PENDING') {
            return res.status(400).json({ status: 'error', error: `Cannot cancel order in ${trade.status} state` });
        }

        const authUserId = req.user?.id || req.user?.userId || trade.userId;
        const { token: sandboxToken } = await getValidSandboxToken(authUserId);
        if (sandboxToken && Array.isArray(trade.sandboxOrderIds)) {
            for (const orderId of trade.sandboxOrderIds) {
                try {
                    await axios.delete(`${SANDBOX_BASE}/v3/order/cancel?order_id=${orderId}`, {
                        headers: sandboxHeaders(sandboxToken),
                    });
                } catch (err) {
                    console.warn(`[PaperTrade Sandbox] Cancel ${orderId} warning:`, err.response?.data || err.message);
                }
            }
        }

        const updated = await dbWrapper.updatePaperTrade(id, { status: 'CANCELLED' });
        invalidatePaperMatcherCache();
        res.status(200).json({ status: 'success', data: updated });
    } catch (error) {
        console.error('Error cancelling pending order:', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
};

export const modifyPendingOrder = async (req, res) => {
    try {
        const { id } = req.params;
        const { quantity, price, trigger_price, slPrice, currentLtp } = req.body;

        const trade = await dbWrapper.getPaperTradeById(id);
        if (!trade) {
            return res.status(404).json({ status: 'error', error: 'Order not found' });
        }
        if (trade.status !== 'PENDING') {
            return res.status(400).json({ status: 'error', error: `Cannot modify order in ${trade.status} state` });
        }

        const nextQty = quantity !== undefined ? Number(quantity) : Number(trade.quantity);
        const nextPrice = price !== undefined ? Number(price) : Number(trade.price);
        const nextTrigger = trigger_price !== undefined ? Number(trigger_price) : Number(trade.triggerPrice || 0);
        const nextSl = slPrice !== undefined ? Number(slPrice) : Number(trade.slPrice || 0);

        const authUserId = req.user?.id || req.user?.userId || trade.userId;
        const { token: sandboxToken } = await getValidSandboxToken(authUserId);
        if (sandboxToken && Array.isArray(trade.sandboxOrderIds)) {
            for (const orderId of trade.sandboxOrderIds) {
                try {
                    await axios.put(`${SANDBOX_BASE}/v3/order/modify`, {
                        order_id: orderId,
                        quantity: nextQty,
                        order_type: trade.orderType || 'LIMIT',
                        validity: 'DAY',
                        price: trade.orderType === 'SL-M' ? 0 : nextPrice,
                        trigger_price: (trade.orderType === 'SL' || trade.orderType === 'SL-M') ? nextTrigger : 0,
                        disclosed_quantity: 0,
                    }, { headers: sandboxHeaders(sandboxToken) });
                } catch (err) {
                    console.warn(`[PaperTrade Sandbox] Modify ${orderId} warning:`, err.response?.data || err.message);
                }
            }
        }

        const updates = {
            quantity: nextQty,
            price: nextPrice,
            triggerPrice: nextTrigger,
            slPrice: nextSl,
        };
        if (currentLtp !== undefined) {
            updates.triggerCondition = determineTriggerCondition({
                type: trade.type,
                orderType: trade.orderType,
                price: trade.orderType === 'SL-M' ? nextTrigger : nextPrice,
                currentLtp,
            });
        }

        const updated = await dbWrapper.updatePaperTrade(id, updates);
        invalidatePaperMatcherCache();
        res.status(200).json({ status: 'success', data: updated });
    } catch (error) {
        console.error('Error modifying pending order:', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
};

export const evaluatePendingOrders = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?.userId || req.body?.userId;
        if (!userId) {
            return res.status(400).json({ status: 'error', error: 'Missing userId' });
        }
        const result = await evaluatePaperOrdersForUser(userId, req.body?.prices || {});
        res.status(200).json({ status: 'success', data: result });
    } catch (error) {
        console.error('Error evaluating pending paper orders:', error);
        res.status(500).json({ status: 'error', error: error.message });
    }
};

export default {
    placeOrder,
    getPortfolio,
    getTrades,
    updateHolding,
    modifyOrder,
    cancelPendingOrder,
    modifyPendingOrder,
    evaluatePendingOrders,
};
