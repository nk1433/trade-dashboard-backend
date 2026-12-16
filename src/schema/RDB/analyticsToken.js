import { DataTypes } from "sequelize";
import { sequelize } from '../../database/index.js';

const AnalyticsToken = sequelize.define("AnalyticsToken", {
  slot: {
    type: DataTypes.INTEGER,
    allowNull: false,
    unique: true,
  },
  accessToken: {
    type: DataTypes.TEXT,
    allowNull: false,
  },
  upstoxUserId: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  issuedAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
  expiresAt: {
    type: DataTypes.DATE,
    allowNull: true,
  },
}, {
  tableName: "analytics_tokens",
  timestamps: true,
});

export default AnalyticsToken;
