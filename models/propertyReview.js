const mongoose = require("mongoose");

const propertyReviewSchema = new mongoose.Schema(
  {
    reviewerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    propertyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Property",
      required: true,
      index: true,
    },
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
    },
    comment: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    status: {
      type: String,
      enum: ["active", "hidden", "flagged"],
      default: "active",
      index: true,
    },
    moderationNote: {
      type: String,
      trim: true,
      default: "",
    },
  },
  { timestamps: true },
);

propertyReviewSchema.index({ reviewerId: 1, propertyId: 1 }, { unique: true });
propertyReviewSchema.index({ propertyId: 1, status: 1, createdAt: -1 });

module.exports =
  mongoose.models.PropertyReview ||
  mongoose.model("PropertyReview", propertyReviewSchema);
