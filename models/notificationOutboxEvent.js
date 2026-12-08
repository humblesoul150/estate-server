const mongoose = require("mongoose");

const notificationOutboxEventSchema = new mongoose.Schema(
  {
    eventKey: { type: String, required: true, unique: true },
    type: { type: String, required: true },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
    status: {
      type: String,
      enum: ["pending", "processing", "failed", "processed"],
      default: "pending",
      index: true,
    },
    attempts: { type: Number, default: 0, min: 0 },
    nextAttemptAt: { type: Date, default: null },
    lockedAt: { type: Date, default: null },
    processedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { timestamps: true },
);

notificationOutboxEventSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
notificationOutboxEventSchema.index({ status: 1, lockedAt: 1 });

module.exports =
  mongoose.models.NotificationOutboxEvent ||
  mongoose.model("NotificationOutboxEvent", notificationOutboxEventSchema);
