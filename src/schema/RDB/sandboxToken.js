import { DataTypes } from "sequelize";
import { sequelize } from '../../database/index.js';

const SandboxToken = sequelize.define("SandboxToken", {
  userId: {
    type: DataTypes.STRING,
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
  tableName: "sandbox_tokens",
  timestamps: true,
});

export default SandboxToken;
