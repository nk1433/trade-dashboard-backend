import mongoose from 'mongoose';

const sectorHistoryCacheSchema = new mongoose.Schema({
  date: {
    type: String,
    required: true,
    unique: true,
  },
  dates: {
    type: [String],
    default: [],
  },
  benchmarkCloses: {
    type: Object,
    default: {},
  },
  stockCloses: {
    type: Object,
    default: {},
  },
}, {
  collection: 'sector_history_cache',
  timestamps: true,
});

const SectorHistoryCache =
  mongoose.models.SectorHistoryCache ||
  mongoose.model('SectorHistoryCache', sectorHistoryCacheSchema);

export default SectorHistoryCache;
