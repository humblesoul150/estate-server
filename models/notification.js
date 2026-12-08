const mongoose = require("mongoose");

const pushTargetDeliverySchema = new mongoose.Schema(
  {
    deviceTokenId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DeviceToken",
      required: true,
    },
    status: {
      type: String,
      enum: ["pending", "sending", "sent", "skipped", "failed"],
      default: "pending",
    },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { _id: false },
);

const channelDeliverySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["pending", "sending", "sent", "skipped", "failed"],
      default: "skipped",
    },
    attempts: { type: Number, default: 0, min: 0 },
    lastError: { type: String, default: null },
    nextAttemptAt: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    reason: { type: String, default: null },
    targets: { type: [pushTargetDeliverySchema], default: undefined },
  },
  { _id: false },
);

const notificationSchema = new mongoose.Schema(
  {
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    eventKey: { type: String, required: true },
    type: {
      type: String,
      required: true,
      enum: [
        "property_submitted",
        "property_approved",
        "property_rejected",
        "message_received",
        "support_message_received",
        "deal_for_saved_property",
        "contacted_listing_updated",
        "property_review_received",
        "property_saved",
        "saved_property_updated",
        "announcement",
      ],
    },
    category: { type: String, required: true },
    title: { type: String, required: true, maxlength: 160 },
    body: { type: String, required: true, maxlength: 1000 },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    readAt: { type: Date, default: null, index: true },
    delivery: {
      inApp: { type: channelDeliverySchema, default: () => ({ status: "sent", sentAt: new Date() }) },
      email: { type: channelDeliverySchema, default: () => ({}) },
      push: { type: channelDeliverySchema, default: () => ({}) },
    },
  },
  { timestamps: true },
);

notificationSchema.index({ recipientId: 1, eventKey: 1 }, { unique: true });
notificationSchema.index({ recipientId: 1, createdAt: -1, _id: -1 });
notificationSchema.index({
  "delivery.email.status": 1,
  "delivery.email.nextAttemptAt": 1,
  createdAt: 1,
});
notificationSchema.index({
  "delivery.push.status": 1,
  "delivery.push.nextAttemptAt": 1,
  createdAt: 1,
});

module.exports =
  mongoose.models.Notification ||
  mongoose.model("Notification", notificationSchema);
