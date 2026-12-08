const mongoose = require("mongoose");

const supportCaseUserSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    firstName: { type: String, default: null },
    lastName: { type: String, default: null },
    email: { type: String, default: null },
    phoneNumber: { type: String, default: null },
    gender: { type: String, default: null },
    avatar: { type: String, default: null },
  },
  { _id: false },
);

const supportCaseMessageSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    sender: { type: String, enum: ["user", "support"], required: true },
    body: { type: String, required: true, maxlength: 4000 },
    createdAt: { type: Date, required: true },
  },
  { _id: false },
);

const supportCaseSchema = new mongoose.Schema(
  {
    caseId: {
      type: String,
      required: true,
      unique: true,
      default: () => `case_${new mongoose.Types.ObjectId().toString()}`,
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
    subject: { type: String, required: true, trim: true, maxlength: 160 },
    priority: {
      type: String,
      enum: ["low", "medium", "high", "urgent"],
      default: "medium",
      required: true,
    },
    status: {
      type: String,
      enum: ["Open", "In progress", "Resolved"],
      default: "Open",
      required: true,
    },
    user: { type: supportCaseUserSchema, required: true },
    assignee: { type: mongoose.Schema.Types.Mixed, default: null },
    messages: { type: [supportCaseMessageSchema], default: [] },
    attachments: { type: [String], default: [] },
    deliveryPayload: { type: mongoose.Schema.Types.Mixed, default: null },
    appliedExternalActions: { type: [String], default: [] },
    deliveryStatus: {
      type: String,
      enum: ["pending", "sending", "accepted", "failed"],
      default: "pending",
      index: true,
    },
    deliveryAttempts: { type: Number, default: 0 },
    nextDeliveryAt: { type: Date, default: null },
    deliveryLockUntil: { type: Date, default: null },
    externalCaseId: { type: String, default: null },
    externalResponseMessage: { type: String, default: null },
    lastDeliveryError: { type: String, default: null, maxlength: 500 },
  },
  { timestamps: true },
);

supportCaseSchema.index(
  { userId: 1, idempotencyKeyHash: 1 },
  { unique: true },
);
supportCaseSchema.index({ deliveryStatus: 1, createdAt: 1 });
supportCaseSchema.index({
  deliveryStatus: 1,
  nextDeliveryAt: 1,
  deliveryLockUntil: 1,
  createdAt: 1,
});

module.exports =
  mongoose.models.SupportCase ||
  mongoose.model("SupportCase", supportCaseSchema);
