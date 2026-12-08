const mongoose = require("mongoose");
const Property = require("../models/property");
const PropertyReview = require("../models/propertyReview");
const Listing = require("../models/listing");
const {
  enqueueNotificationEvent,
  withNotificationTransaction,
} = require("../utils/notificationOutbox");

const isValidObjectId = (value) => mongoose.Types.ObjectId.isValid(value);

const serializePropertyReview = (review) => {
  const reviewer =
    review.reviewerId && review.reviewerId._id ? review.reviewerId : null;
  const property =
    review.propertyId && review.propertyId._id ? review.propertyId : null;

  return {
    id: String(review._id),
    reviewerId: String(reviewer?._id ?? review.reviewerId ?? ""),
    propertyId: String(property?._id ?? review.propertyId),
    rating: Number(review.rating),
    comment: review.comment || "",
    status: review.status,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    reviewer: reviewer
      ? {
          id: String(reviewer._id),
          firstName: reviewer.firstName || "",
          lastName: reviewer.lastName || "",
          avatar: reviewer.avatar || null,
        }
      : null,
    property: property
      ? {
          id: String(property._id),
          name: property.name || "Property",
        }
      : null,
  };
};

const buildPropertyRatingSummary = async (propertyId) => {
  const [summary] = await PropertyReview.aggregate([
    { $match: { propertyId: new mongoose.Types.ObjectId(String(propertyId)), status: "active" } },
    {
      $group: {
        _id: null,
        totalReviews: { $sum: 1 },
        averageRating: { $avg: "$rating" },
      },
    },
  ]);
  const totalReviews = summary?.totalReviews ?? 0;

  return {
    averageRating: totalReviews
      ? Number(Number(summary.averageRating).toFixed(1))
      : 0,
    totalReviews,
    ratingCount: totalReviews,
  };
};

const findEligibleProperty = async (propertyId) => {
  const property = await Property.findById(propertyId);
  if (
    !property ||
    property.moderationStatus !== "approved" ||
    property.isArchived === true
  ) {
    return null;
  }

  const publishedListing = await Listing.findOne({
    propertyId: property._id,
    status: "published",
  }).select("_id");

  return publishedListing ? property : null;
};

const normalizeReviewInput = (input) => {
  const rating = Number(input.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return { error: "Rating must be a whole number between 1 and 5" };
  }

  const comment = typeof input.comment === "string" ? input.comment.trim() : "";
  if (comment.length > 1000) {
    return { error: "Review comment must be 1000 characters or less" };
  }

  return { rating, comment };
};

const normalizeModerationPayload = (input = {}) => {
  const status = String(input.status ?? "").trim();
  if (!["active", "hidden", "flagged"].includes(status)) {
    return { error: "Review status must be one of active, hidden, or flagged" };
  }

  const moderationNote =
    typeof input.moderationNote === "string" ? input.moderationNote.trim() : "";
  if (moderationNote.length > 500) {
    return { error: "Moderation note must be 500 characters or less" };
  }

  return { status, moderationNote };
};

const getPropertyReviewList = async (req, res) => {
  try {
    const { propertyId } = req.params;
    if (!isValidObjectId(propertyId)) {
      return res.status(400).json({ message: "Invalid property id" });
    }

    const property = await findEligibleProperty(propertyId);
    if (!property) {
      return res.status(404).json({ message: "Property not found" });
    }

    const reviews = await PropertyReview.find({
      propertyId,
      status: "active",
    })
      .sort({ createdAt: -1 })
      .populate("reviewerId", "firstName lastName avatar");
    const ownReview = req.user?.userId
      ? await PropertyReview.findOne({
          propertyId,
          reviewerId: req.user.userId,
        }).populate("reviewerId", "firstName lastName avatar")
      : null;

    return res.status(200).json({
      success: true,
      reviews: reviews.map(serializePropertyReview),
      myReview: ownReview ? serializePropertyReview(ownReview) : null,
      summary: await buildPropertyRatingSummary(propertyId),
    });
  } catch (error) {
    console.error("List property reviews error:", error.message);
    return res.status(500).json({ message: "Unable to load property reviews" });
  }
};

const getPropertyReviewSummary = async (req, res) => {
  try {
    const { propertyId } = req.params;
    if (!isValidObjectId(propertyId)) {
      return res.status(400).json({ message: "Invalid property id" });
    }

    if (!(await findEligibleProperty(propertyId))) {
      return res.status(404).json({ message: "Property not found" });
    }

    return res.status(200).json({
      success: true,
      summary: await buildPropertyRatingSummary(propertyId),
    });
  } catch (error) {
    console.error("Property review summary error:", error.message);
    return res.status(500).json({ message: "Unable to load property review summary" });
  }
};

const createPropertyReview = async (req, res) => {
  try {
    const { propertyId } = req.params;
    const reviewerId = req.user.userId;
    if (!isValidObjectId(propertyId)) {
      return res.status(400).json({ message: "Invalid property id" });
    }
    if (!(await isValidObjectId(reviewerId))) {
      return res.status(401).json({ message: "Invalid authenticated user" });
    }

    const property = await findEligibleProperty(propertyId);
    if (!property) {
      return res.status(404).json({ message: "Property not found" });
    }
    if (String(property.ownerId) === String(reviewerId)) {
      return res.status(400).json({ message: "You cannot review your own property" });
    }

    const payload = normalizeReviewInput(req.body);
    if (payload.error) {
      return res.status(400).json({ message: payload.error });
    }

    let review;
    await withNotificationTransaction(async (session) => {
      [review] = await PropertyReview.create([{
        reviewerId,
        propertyId,
        rating: payload.rating,
        comment: payload.comment,
      }], { session });
      await enqueueNotificationEvent(session, {
        eventKey: `property-review:${String(review._id)}`,
        type: "property_review_received",
        payload: {
          property: {
            _id: property._id,
            ownerId: property.ownerId,
            name: property.name,
          },
          review: { _id: review._id, rating: review.rating },
        },
      });
    }, req.app);
    const populatedReview = await PropertyReview.findById(review._id).populate(
      "reviewerId",
      "firstName lastName avatar",
    );

    return res.status(201).json({
      success: true,
      review: serializePropertyReview(populatedReview),
      summary: await buildPropertyRatingSummary(propertyId),
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: "You already reviewed this property" });
    }
    console.error("Create property review error:", error.message);
    return res.status(500).json({ message: "Unable to create property review" });
  }
};

const updatePropertyReview = async (req, res) => {
  try {
    const review = await PropertyReview.findById(req.params.reviewId);
    if (!review) {
      return res.status(404).json({ message: "Property review not found" });
    }
    if (String(review.reviewerId) !== String(req.user.userId)) {
      return res.status(403).json({ message: "You can only edit your own review" });
    }

    const payload = normalizeReviewInput({
      rating: req.body.rating ?? review.rating,
      comment: req.body.comment ?? review.comment,
    });
    if (payload.error) {
      return res.status(400).json({ message: payload.error });
    }

    review.rating = payload.rating;
    review.comment = payload.comment;
    await review.save();
    const populatedReview = await PropertyReview.findById(review._id)
      .populate("reviewerId", "firstName lastName avatar")
      .populate("propertyId", "name");

    return res.status(200).json({
      success: true,
      review: serializePropertyReview(populatedReview),
      summary: await buildPropertyRatingSummary(review.propertyId),
    });
  } catch (error) {
    console.error("Update property review error:", error.message);
    return res.status(500).json({ message: "Unable to update property review" });
  }
};

const deletePropertyReview = async (req, res) => {
  try {
    const review = await PropertyReview.findById(req.params.reviewId);
    if (!review) {
      return res.status(404).json({ message: "Property review not found" });
    }
    if (
      req.user.role !== "admin" &&
      String(review.reviewerId) !== String(req.user.userId)
    ) {
      return res.status(403).json({ message: "You can only delete your own review" });
    }

    const propertyId = String(review.propertyId);
    await review.deleteOne();
    return res.status(200).json({
      success: true,
      message: "Property review removed successfully",
      reviewId: req.params.reviewId,
      summary: await buildPropertyRatingSummary(propertyId),
    });
  } catch (error) {
    console.error("Delete property review error:", error.message);
    return res.status(500).json({ message: "Unable to delete property review" });
  }
};

const moderatePropertyReview = async (req, res) => {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Admin access required" });
    }

    const review = await PropertyReview.findById(req.params.reviewId);
    if (!review) {
      return res.status(404).json({ message: "Property review not found" });
    }
    const payload = normalizeModerationPayload(req.body);
    if (payload.error) {
      return res.status(400).json({ message: payload.error });
    }

    review.status = payload.status;
    review.moderationNote = payload.moderationNote;
    await review.save();
    const populatedReview = await PropertyReview.findById(review._id)
      .populate("reviewerId", "firstName lastName avatar")
      .populate("propertyId", "name");

    return res.status(200).json({
      success: true,
      review: serializePropertyReview(populatedReview),
      summary: await buildPropertyRatingSummary(review.propertyId),
    });
  } catch (error) {
    console.error("Moderate property review error:", error.message);
    return res.status(500).json({ message: "Unable to moderate property review" });
  }
};

module.exports = {
  buildPropertyRatingSummary,
  createPropertyReview,
  deletePropertyReview,
  getPropertyReviewList,
  getPropertyReviewSummary,
  moderatePropertyReview,
  serializePropertyReview,
  updatePropertyReview,
};
