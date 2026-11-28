import mongoose from "mongoose";

const sandboxTokenSchema = new mongoose.Schema({
  userId: {
    type: String,
    required: true,
    unique: true,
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
  collection: "sandbox_tokens",
  timestamps: true,
});

const SandboxToken = mongoose.model("SandboxToken", sandboxTokenSchema);

export default SandboxToken;
