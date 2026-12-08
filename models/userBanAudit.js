const mongoose = require("mongoose");

const userBanAuditSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    action: {
      type: String,
      enum: ["ban", "unban"],
      required: true,
    },
    previousStatus: { type: Boolean, required: true },
    status: { type: Boolean, required: true },
    reason: { type: String, default: null, maxlength: 500 },
    actor: { type: String, required: true },
    requestId: { type: String, required: true, unique: true },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  },
);

userBanAuditSchema.index({ userId: 1, createdAt: -1 });

module.exports =
  mongoose.models.UserBanAudit ||
  mongoose.model("UserBanAudit", userBanAuditSchema);
