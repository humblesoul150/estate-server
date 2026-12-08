const assert = require("node:assert/strict");
const { after, test } = require("node:test");
const mongoose = require("mongoose");
const Property = require("../models/property");
const PropertyReview = require("../models/propertyReview");
const Listing = require("../models/listing");
const Review = require("../models/review");
const {
  buildPropertyRatingSummary,
  createPropertyReview,
  getPropertyReviewList,
  moderatePropertyReview,
} = require("../controllers/propertyReviewController");
const { listReviewsAdmin } = require("../controllers/reviewController");
after(require("./helpers/mockNotificationTransactions")());

const response = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const saveOriginals = () => ({
  propertyFindById: Property.findById,
  listingFindOne: Listing.findOne,
  reviewCreate: PropertyReview.create,
  reviewFindById: PropertyReview.findById,
  reviewFind: PropertyReview.find,
  reviewFindOne: PropertyReview.findOne,
  reviewAggregate: PropertyReview.aggregate,
  ownerReviewFind: Review.find,
});

const restoreOriginals = (originals) => {
  Property.findById = originals.propertyFindById;
  Listing.findOne = originals.listingFindOne;
  PropertyReview.create = originals.reviewCreate;
  PropertyReview.findById = originals.reviewFindById;
  PropertyReview.find = originals.reviewFind;
  PropertyReview.findOne = originals.reviewFindOne;
  PropertyReview.aggregate = originals.reviewAggregate;
  Review.find = originals.ownerReviewFind;
};

const setupEligibleProperty = (propertyId, ownerId) => {
  Property.findById = async () => ({
    _id: propertyId,
    ownerId,
    moderationStatus: "approved",
    isArchived: false,
    toObject() {
      return {
        _id: this._id,
        ownerId: this.ownerId,
        moderationStatus: this.moderationStatus,
      };
    },
  });
  Listing.findOne = () => ({
    select: async () => ({ _id: new mongoose.Types.ObjectId() }),
  });
};

test("property review creation stores a property target without owner-review fields", async () => {
  const originals = saveOriginals();
  const propertyId = new mongoose.Types.ObjectId();
  const reviewerId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const createdId = new mongoose.Types.ObjectId();
  let created;
  setupEligibleProperty(propertyId, ownerId);
  PropertyReview.create = async ([payload]) => {
    created = payload;
    return [{
      _id: createdId,
      reviewerId,
      propertyId,
      rating: payload.rating,
      toObject() {
        return {
          _id: this._id,
          reviewerId: this.reviewerId,
          propertyId: this.propertyId,
          rating: this.rating,
        };
      },
    }];
  };
  PropertyReview.findById = () => ({
    populate: async () => ({
      _id: createdId,
      reviewerId: { _id: reviewerId, firstName: "A", lastName: "Reviewer" },
      propertyId,
      rating: 5,
      comment: "Helpful feedback",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
  });
  PropertyReview.aggregate = async () => [
    { totalReviews: 1, averageRating: 5 },
  ];

  try {
    const res = response();
    await createPropertyReview(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: reviewerId.toString() },
        body: { rating: 5, comment: " Helpful feedback " },
      },
      res,
    );

    assert.equal(res.statusCode, 201);
    assert.equal(String(created.reviewerId), reviewerId.toString());
    assert.equal(String(created.propertyId), propertyId.toString());
    assert.equal(created.reviewedUserId, undefined);
    assert.equal(created.comment, "Helpful feedback");
    assert.equal(res.body.summary.totalReviews, 1);
  } finally {
    restoreOriginals(originals);
  }
});

test("property owner cannot review their own property", async () => {
  const originals = saveOriginals();
  const propertyId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  setupEligibleProperty(propertyId, ownerId);
  let createCalled = false;
  PropertyReview.create = async () => {
    createCalled = true;
  };

  try {
    const res = response();
    await createPropertyReview(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: ownerId.toString() },
        body: { rating: 4, comment: "" },
      },
      res,
    );

    assert.equal(res.statusCode, 400);
    assert.equal(createCalled, false);
  } finally {
    restoreOriginals(originals);
  }
});

test("property review creation rejects properties without a published listing", async () => {
  const originals = saveOriginals();
  const propertyId = new mongoose.Types.ObjectId();
  const reviewerId = new mongoose.Types.ObjectId();
  setupEligibleProperty(propertyId, new mongoose.Types.ObjectId());
  Listing.findOne = () => ({ select: async () => null });
  let createCalled = false;
  PropertyReview.create = async () => {
    createCalled = true;
  };

  try {
    const res = response();
    await createPropertyReview(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: reviewerId.toString() },
        body: { rating: 4, comment: "" },
      },
      res,
    );

    assert.equal(res.statusCode, 404);
    assert.equal(createCalled, false);
  } finally {
    restoreOriginals(originals);
  }
});

test("property review creation reports duplicate reviewer/property records", async () => {
  const originals = saveOriginals();
  const propertyId = new mongoose.Types.ObjectId();
  const reviewerId = new mongoose.Types.ObjectId();
  setupEligibleProperty(propertyId, new mongoose.Types.ObjectId());
  PropertyReview.create = async () => {
    const error = new Error("Duplicate property review");
    error.code = 11000;
    throw error;
  };

  try {
    const res = response();
    await createPropertyReview(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: reviewerId.toString() },
        body: { rating: 4, comment: "" },
      },
      res,
    );

    assert.equal(res.statusCode, 409);
    assert.match(res.body.message, /already reviewed/i);
  } finally {
    restoreOriginals(originals);
  }
});

test("property review list exposes a hidden review only as the signed-in user's own review", async () => {
  const originals = saveOriginals();
  const propertyId = new mongoose.Types.ObjectId();
  const reviewerId = new mongoose.Types.ObjectId();
  const hiddenReviewId = new mongoose.Types.ObjectId();
  setupEligibleProperty(propertyId, new mongoose.Types.ObjectId());
  PropertyReview.find = () => ({
    sort() {
      return this;
    },
    populate: async () => [],
  });
  PropertyReview.findOne = (filter) => {
    assert.equal(String(filter.reviewerId), reviewerId.toString());
    return {
      populate: async () => ({
        _id: hiddenReviewId,
        reviewerId: { _id: reviewerId, firstName: "A" },
        propertyId,
        rating: 3,
        comment: "Needs attention",
        status: "hidden",
      }),
    };
  };
  PropertyReview.aggregate = async () => [];

  try {
    const res = response();
    await getPropertyReviewList(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: reviewerId.toString() },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reviews.length, 0);
    assert.equal(res.body.myReview.id, hiddenReviewId.toString());
    assert.equal(res.body.myReview.status, "hidden");
  } finally {
    restoreOriginals(originals);
  }
});

test("property rating summary aggregates active reviews for only that property", async () => {
  const originals = saveOriginals();
  const propertyId = new mongoose.Types.ObjectId();
  let aggregatePipeline;
  PropertyReview.aggregate = async (pipeline) => {
    aggregatePipeline = pipeline;
    return [{ totalReviews: 2, averageRating: 4.25 }];
  };

  try {
    const summary = await buildPropertyRatingSummary(propertyId);
    assert.equal(summary.averageRating, 4.3);
    assert.equal(summary.totalReviews, 2);
    assert.equal(summary.ratingCount, 2);
    assert.equal(String(aggregatePipeline[0].$match.propertyId), propertyId.toString());
    assert.equal(aggregatePipeline[0].$match.status, "active");
  } finally {
    restoreOriginals(originals);
  }
});

test("admin review queue keeps owner and property review types distinct", async () => {
  const originals = saveOriginals();
  const ownerReviewId = new mongoose.Types.ObjectId();
  const propertyReviewId = new mongoose.Types.ObjectId();
  const propertyId = new mongoose.Types.ObjectId();
  const reviewerId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const timestamp = new Date();
  const asQuery = (result) => ({
    sort() {
      return this;
    },
    populate() {
      return this;
    },
    then(resolve, reject) {
      return Promise.resolve(result).then(resolve, reject);
    },
  });
  Review.find = () =>
    asQuery([
      {
        _id: ownerReviewId,
        reviewerId: { _id: reviewerId, firstName: "R" },
        reviewedUserId: { _id: ownerId, firstName: "O", role: "landlord" },
        propertyId: null,
        rating: 4,
        comment: "Owner feedback",
        status: "active",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);
  PropertyReview.find = () =>
    asQuery([
      {
        _id: propertyReviewId,
        reviewerId: { _id: reviewerId, firstName: "R" },
        propertyId: { _id: propertyId, name: "Example property" },
        rating: 5,
        comment: "Property feedback",
        status: "active",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);

  try {
    const res = response();
    await listReviewsAdmin({ user: { role: "admin" }, query: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      res.body.reviews.map((review) => review.reviewType).sort(),
      ["owner", "property"],
    );
    assert.equal(
      res.body.reviews.find((review) => review.id === propertyReviewId.toString())
        .property.name,
      "Example property",
    );
  } finally {
    restoreOriginals(originals);
  }
});

test("moderating a property review recalculates its property summary", async () => {
  const originals = saveOriginals();
  const reviewId = new mongoose.Types.ObjectId();
  const propertyId = new mongoose.Types.ObjectId();
  const reviewerId = new mongoose.Types.ObjectId();
  let lookups = 0;
  const review = {
    _id: reviewId,
    reviewerId,
    propertyId,
    rating: 2,
    comment: "Needs attention",
    status: "flagged",
    moderationNote: "Reported",
    createdAt: new Date(),
    updatedAt: new Date(),
    async save() {},
  };
  PropertyReview.findById = () => {
    lookups += 1;
    if (lookups === 1) return Promise.resolve(review);
    return {
      populate() {
        return this;
      },
      then(resolve, reject) {
        return Promise.resolve({
          ...review,
          reviewerId: { _id: reviewerId, firstName: "R" },
          propertyId: { _id: propertyId, name: "Reviewed property" },
        }).then(resolve, reject);
      },
    };
  };
  PropertyReview.aggregate = async () => [
    { totalReviews: 0, averageRating: 0 },
  ];

  try {
    const res = response();
    await moderatePropertyReview(
      {
        params: { reviewId: reviewId.toString() },
        user: { role: "admin" },
        body: { status: "hidden", moderationNote: "Not relevant" },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(review.status, "hidden");
    assert.equal(review.moderationNote, "Not relevant");
    assert.equal(res.body.summary.totalReviews, 0);
    assert.equal(res.body.review.propertyId, propertyId.toString());
  } finally {
    restoreOriginals(originals);
  }
});
