const mongoose = require("mongoose");

const communicationCampaignSchema = new mongoose.Schema(
  {
    appId: { type: String, required: true, maxlength: 64 },
    idempotencyKey: { type: String, required: true, maxlength: 128 },
    payloadHash: { type: String, required: true, maxlength: 64 },
    type: {
      type: String,
      enum: ["announcement", "direct_message"],
      required: true,
    },
    title: { type: String, default: "", maxlength: 160 },
    body: { type: String, required: true, maxlength: 1000 },
    channels: {
      type: [String],
      enum: ["in_app", "push", "email"],
      default: [],
    },
    audience: {
      userIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
      verification: {
        type: String,
        enum: ["any", "verified", "unverified"],
        default: "any",
      },
      activeOnly: { type: Boolean, default: false },
      subscriptionStatus: {
        type: String,
        enum: ["any", "active", "inactive"],
        default: "any",
      },
    },
    recipientUserId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    messageId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    lastUserId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    status: {
      type: String,
      enum: ["queued", "processing", "completed", "failed"],
      default: "queued",
      index: true,
    },
    recipientCount: { type: Number, default: 0, min: 0 },
    lastError: { type: String, default: null, maxlength: 500 },
    actorId: { type: String, required: true, maxlength: 128 },
    actorName: { type: String, default: "", maxlength: 160 },
  },
  { timestamps: true },
);

communicationCampaignSchema.index(
  { appId: 1, idempotencyKey: 1 },
  { unique: true },
);
communicationCampaignSchema.index({ appId: 1, createdAt: -1 });

module.exports =
  mongoose.models.CommunicationCampaign ||
  mongoose.model("CommunicationCampaign", communicationCampaignSchema);
