import mongoose from "mongoose";

const analyticsTokenSchema = new mongoose.Schema({
  slot: {
    type: Number,
    required: true,
    unique: true,
    enum: [1, 2],
  },
  accessToken: {
    type: String,
    required: true,
  },
  upstoxUserId: {
    type: String,
    default: null,
  },
  issuedAt: {
    type: Date,
    default: null,
  },
  expiresAt: {
    type: Date,
    default: null,
  },
}, {
  collection: "analytics_tokens",
  timestamps: true,
});

const AnalyticsToken =
  mongoose.models.AnalyticsToken ||
  mongoose.model("AnalyticsToken", analyticsTokenSchema);

export default AnalyticsToken;
