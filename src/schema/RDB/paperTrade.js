import { DataTypes } from 'sequelize';
import { sequelize } from '../../database/index.js';

const PaperTrade = sequelize.define('PaperTrade', {
    id: {
        type: DataTypes.INTEGER,
        autoIncrement: true,
        primaryKey: true,
    },
    userId: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    symbol: {
        type: DataTypes.STRING,
        allowNull: false,
    },
    instrument_token: {
        type: DataTypes.STRING,
        allowNull: true,
    },
    quantity: {
        type: DataTypes.INTEGER,
        allowNull: false,
    },
    price: {
        type: DataTypes.FLOAT,
        allowNull: false,
    },
    triggerPrice: {
        type: DataTypes.FLOAT,
        defaultValue: 0,
    },
    orderType: {
        type: DataTypes.STRING,
        defaultValue: 'MARKET',
    },
    triggerCondition: {
        type: DataTypes.STRING,
        defaultValue: '',
    },
    type: {
        type: DataTypes.STRING, // 'BUY' or 'SELL'
        allowNull: false,
    },
    slPrice: {
        type: DataTypes.FLOAT,
        defaultValue: 0,
    },
    riskAmount: {
        type: DataTypes.FLOAT,
        defaultValue: 0,
    },
    riskPercentage: {
        type: DataTypes.FLOAT,
        defaultValue: 0,
    },
    slStrategy: {
        type: DataTypes.STRING,
        defaultValue: '',
    },
    slPercentage: {
        type: DataTypes.FLOAT,
        defaultValue: 0,
    },
    sandboxOrderIds: {
        type: DataTypes.JSONB,
        defaultValue: [],
    },
    slSandboxOrderIds: {
        type: DataTypes.JSONB,
        defaultValue: [],
    },
    timestamp: {
        type: DataTypes.DATE,
        defaultValue: DataTypes.NOW,
    },
    executedAt: {
        type: DataTypes.DATE,
        allowNull: true,
    },
    status: {
        type: DataTypes.STRING,
        defaultValue: 'EXECUTED',
    },
    rejectionReason: {
        type: DataTypes.STRING,
        defaultValue: '',
    },
}, {
    tableName: 'paper_trades',
    timestamps: true,
});

export default PaperTrade;
