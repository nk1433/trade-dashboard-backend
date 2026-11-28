import mongoose from 'mongoose';

const paperTradeSchema = new mongoose.Schema({
    userId: { type: String, required: true },
    symbol: { type: String, required: true },
    instrument_token: { type: String, default: null },
    quantity: { type: Number, required: true },
    price: { type: Number, required: true },
    triggerPrice: { type: Number, default: 0 },
    orderType: { type: String, default: 'MARKET' }, // MARKET, LIMIT, SL, SL-M
    triggerCondition: { type: String, default: '' }, // GTE or LTE for PENDING orders
    type: { type: String, required: true }, // 'BUY' or 'SELL'
    slPrice: { type: Number, default: 0 },
    riskAmount: { type: Number, default: 0 },
    riskPercentage: { type: Number, default: 0 },
    slStrategy: { type: String, default: '' },
    slPercentage: { type: Number, default: 0 },
    sandboxOrderIds: { type: [String], default: [] },
    slSandboxOrderIds: { type: [String], default: [] },
    timestamp: { type: Date, default: Date.now },
    executedAt: { type: Date, default: null },
    status: { type: String, default: 'EXECUTED' }, // PENDING, EXECUTED, CANCELLED, REJECTED
    rejectionReason: { type: String, default: '' },
}, { timestamps: true });

const PaperTrade = mongoose.model('PaperTrade', paperTradeSchema);

export default PaperTrade;
