import { DataTypes } from 'sequelize';
import { sequelize } from '../../database/index.js';

const WormSnapshot = sequelize.define('WormSnapshot', {
  date: {
    type: DataTypes.STRING,
    primaryKey: true,
    allowNull: false,
  },
  points: {
    type: DataTypes.JSONB,
    defaultValue: [],
  },
  latestQuotes: {
    type: DataTypes.JSONB,
    defaultValue: {},
  },
}, {
  tableName: 'worm_snapshots',
  timestamps: true,
});

export default WormSnapshot;
