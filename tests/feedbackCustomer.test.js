const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Users = require("../models/user");
const FeedbackSubmission = require("../models/feedbackSubmission");
const { createFeedback, _test } = require("../controllers/feedbackController");

const response = () => ({
  statusCode: null,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const request = (feedback, userId, idempotencyKey = "feedback-key-123") => ({
  body: { feedback },
  user: { userId: String(userId) },
  get: (name) => (name === "Idempotency-Key" ? idempotencyKey : undefined),
});

test("feedback intake snapshots authenticated profile data and queues the provider payload", async (t) => {
  const originals = {
    findById: Users.findById,
    findOne: FeedbackSubmission.findOne,
    create: FeedbackSubmission.create,
    legacyIntegrations: process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS,
  };
  const userId = new mongoose.Types.ObjectId();
  let created;
  Users.findById = () => ({
    select: async () => ({
      firstName: "Ada",
      lastName: "Lovelace",
      email: "ada@example.com",
      avatar: { url: "https://images.example.com/ada.png" },
    }),
  });
  FeedbackSubmission.findOne = async () => null;
  process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = "true";
  FeedbackSubmission.create = async (value) => {
    created = value;
    return value;
  };
  t.after(() => {
    Users.findById = originals.findById;
    FeedbackSubmission.findOne = originals.findOne;
    FeedbackSubmission.create = originals.create;
    if (originals.legacyIntegrations === undefined) {
      delete process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS;
    } else {
      process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = originals.legacyIntegrations;
    }
  });

  const res = response();
  await createFeedback(request("  Add a map filter.  ", userId), res);

  assert.equal(res.statusCode, 202);
  assert.equal(res.body.feedbackId, created.feedbackId);
  assert.equal(created.feedback, "Add a map filter.");
  assert.deepEqual(created.deliveryPayload, {
    feedback: "Add a map filter.",
    datePosted: created.createdAt.toISOString(),
    userId: String(userId),
    userProfile: {
      name: "Ada Lovelace",
      email: "ada@example.com",
      avatar: "https://images.example.com/ada.png",
    },
  });
});

test("feedback intake rejects client-supplied profile fields", async (t) => {
  const originalFindOne = FeedbackSubmission.findOne;
  FeedbackSubmission.findOne = async () => null;
  t.after(() => {
    FeedbackSubmission.findOne = originalFindOne;
  });

  const req = request("A suggestion", new mongoose.Types.ObjectId());
  req.body.userProfile = { name: "Untrusted Name" };
  const res = response();
  await createFeedback(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.message, "Unsupported feedback fields.");
});

test("a repeated idempotency key returns its queued submission", async (t) => {
  const originalFindOne = FeedbackSubmission.findOne;
  const userId = new mongoose.Types.ObjectId();
  const existing = {
    feedbackId: "feedback_existing",
    userId,
    submissionHash: _test.digest("Same suggestion"),
    deliveryStatus: "pending",
  };
  FeedbackSubmission.findOne = async () => existing;
  t.after(() => {
    FeedbackSubmission.findOne = originalFindOne;
  });

  const res = response();
  await createFeedback(request("Same suggestion", userId), res);

  assert.equal(res.statusCode, 202);
  assert.equal(res.body.feedbackId, "feedback_existing");
});

test("an idempotency key cannot be reused for different feedback", async (t) => {
  const originalFindOne = FeedbackSubmission.findOne;
  FeedbackSubmission.findOne = async () => ({
    feedbackId: "feedback_existing",
    submissionHash: _test.digest("Original suggestion"),
    deliveryStatus: "pending",
  });
  t.after(() => {
    FeedbackSubmission.findOne = originalFindOne;
  });

  const res = response();
  await createFeedback(
    request("Different suggestion", new mongoose.Types.ObjectId()),
    res,
  );

  assert.equal(res.statusCode, 409);
});
