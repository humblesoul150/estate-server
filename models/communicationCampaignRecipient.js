const mongoose = require("mongoose");

const communicationCampaignRecipientSchema = new mongoose.Schema(
  {
    campaignId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CommunicationCampaign",
      required: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    notificationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Notification",
      default: null,
    },
    status: {
      type: String,
      enum: ["queued", "skipped"],
      required: true,
    },
    skipReason: { type: String, default: null, maxlength: 120 },
    delivery: {
      inApp: { type: String, default: "skipped" },
      email: { type: String, default: "skipped" },
      push: { type: String, default: "skipped" },
    },
  },
  { timestamps: true },
);

communicationCampaignRecipientSchema.index(
  { campaignId: 1, userId: 1 },
  { unique: true },
);

module.exports =
  mongoose.models.CommunicationCampaignRecipient ||
  mongoose.model(
    "CommunicationCampaignRecipient",
    communicationCampaignRecipientSchema,
  );
