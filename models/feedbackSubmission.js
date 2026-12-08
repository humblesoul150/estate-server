const mongoose = require("mongoose");

const userProfileSchema = new mongoose.Schema(
  {
    name: { type: String, default: null },
    email: { type: String, default: null },
    avatar: { type: String, default: null },
  },
  { _id: false },
);

const feedbackSubmissionSchema = new mongoose.Schema(
  {
    feedbackId: {
      type: String,
      required: true,
      unique: true,
      default: () => `feedback_${new mongoose.Types.ObjectId().toString()}`,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    portfolioAppId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "App",
      default: null,
      index: true,
    },
    idempotencyKeyHash: { type: String, required: true },
    submissionHash: { type: String, required: true },
    feedback: { type: String, required: true, trim: true, maxlength: 1000 },
    userProfile: { type: userProfileSchema, required: true },
    deliveryPayload: { type: mongoose.Schema.Types.Mixed, required: true },
    deliveryStatus: {
      type: String,
      enum: ["pending", "sending", "accepted", "failed"],
      default: "pending",
      index: true,
    },
    deliveryAttempts: { type: Number, default: 0 },
    nextDeliveryAt: { type: Date, default: null },
    deliveryLockUntil: { type: Date, default: null },
    lastDeliveryError: { type: String, default: null, maxlength: 500 },
  },
  { timestamps: true },
);

feedbackSubmissionSchema.index(
  { userId: 1, idempotencyKeyHash: 1 },
  { unique: true },
);
feedbackSubmissionSchema.index({ deliveryStatus: 1, createdAt: 1 });
feedbackSubmissionSchema.index({
  deliveryStatus: 1,
  nextDeliveryAt: 1,
  deliveryLockUntil: 1,
  createdAt: 1,
});

module.exports =
  mongoose.models.FeedbackSubmission ||
  mongoose.model("FeedbackSubmission", feedbackSubmissionSchema);
