import mongoose from 'mongoose';

const wormPointSchema = new mongoose.Schema({
  time: { type: String, required: true },
  ts: { type: Number, required: true },
  newHighs: { type: Number, default: 0 },
  newLows: { type: Number, default: 0 },
  strongStartCount: { type: Number, default: 0 },
  turnover: { type: Number, default: 0 },
  upTurnover: { type: Number, default: 0 },
  downTurnover: { type: Number, default: 0 },
}, { _id: false });

const wormSnapshotSchema = new mongoose.Schema({
  date: {
    type: String,
    required: true,
    unique: true,
  },
  points: {
    type: [wormPointSchema],
    default: [],
  },
  latestQuotes: {
    type: Object,
    default: {},
  },
}, {
  collection: 'worm_snapshots',
  timestamps: true,
});

const WormSnapshot = mongoose.models.WormSnapshot || mongoose.model('WormSnapshot', wormSnapshotSchema);

export default WormSnapshot;
