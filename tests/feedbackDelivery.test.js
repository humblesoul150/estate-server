const assert = require("node:assert/strict");
const { test } = require("node:test");
const axios = require("axios");
const FeedbackSubmission = require("../models/feedbackSubmission");
const { getExternalFeedbackConfig } = require("../utils/externalFeedbackIntegration");
const {
  processPendingFeedbackDeliveries,
  _test: { isRetryable, nextRetryAt, MAX_ATTEMPTS },
} = require("../utils/feedbackDelivery");

const withDeliveryEnvironment = (callback) => {
  const names = [
    "EXTERNAL_FEEDBACK_ENDPOINT_URL",
    "EXTERNAL_FEEDBACK_API_KEY",
    "EXTERNAL_SUPPORT_API_KEY",
    "INTEGRATION_API_KEY",
    "INTEGRATION_BAN_API_KEY",
    "PORTFOLIO_SUPPORT_CALLBACK_API_KEY",
    "PORTFOLIO_COMMUNICATIONS_API_KEY",
    "NODE_ENV",
    "ESTATE_ALLOW_LEGACY_INTEGRATIONS",
  ];
  const previous = Object.fromEntries(
    names.map((name) => [name, process.env[name]]),
  );
  process.env.EXTERNAL_FEEDBACK_ENDPOINT_URL =
    "https://portfolio.example/api/integrations/feedback";
  process.env.EXTERNAL_FEEDBACK_API_KEY =
    "feedback-delivery-test-key-with-at-least-32-bytes";
  process.env.EXTERNAL_SUPPORT_API_KEY = "different-support-key";
  process.env.INTEGRATION_API_KEY = "different-user-export-key";
  process.env.INTEGRATION_BAN_API_KEY = "different-ban-key";
  process.env.PORTFOLIO_SUPPORT_CALLBACK_API_KEY = "different-support-callback-key";
  process.env.PORTFOLIO_COMMUNICATIONS_API_KEY = "different-communications-key";
  process.env.NODE_ENV = "test";
  process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = "true";
  return callback(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
};

const makeSubmission = () => ({
  _id: "submission-id",
  feedbackId: "feedback_65aabbccddeeff0011223344",
  deliveryStatus: "sending",
  deliveryAttempts: 1,
  deliveryPayload: {
    feedback: "Add a distance filter.",
    datePosted: "2026-12-01T10:00:00.000Z",
    userId: "65aabbccddeeff0011223344",
    userProfile: {
      name: "Ada Lovelace",
      email: "ada@example.com",
      avatar: null,
    },
  },
});

test("feedback delivery retries transient failures with bounded backoff", () => {
  assert.equal(isRetryable({ externalStatus: 503 }), true);
  assert.equal(isRetryable({ externalStatus: 429 }), true);
  assert.equal(isRetryable({ externalStatus: 401 }), false);
  assert.equal(isRetryable(new Error("network unavailable")), true);
  assert.equal(nextRetryAt(1, 1000).getTime(), 31_000);
  assert.equal(nextRetryAt(MAX_ATTEMPTS, 1000).getTime(), 3_601_000);
});

test("feedback integration rejects a key reused for another integration", async (t) => {
  await withDeliveryEnvironment(async (restoreEnvironment) => {
    t.after(restoreEnvironment);
    process.env.PORTFOLIO_COMMUNICATIONS_API_KEY = process.env.EXTERNAL_FEEDBACK_API_KEY;
    assert.throws(
      getExternalFeedbackConfig,
      { code: "FEEDBACK_INTEGRATION_NOT_CONFIGURED" },
    );
  });
});

test("delivery accepts any successful 2xx response and sends the stored payload", async (t) => {
  const originals = {
    findOneAndUpdate: FeedbackSubmission.findOneAndUpdate,
    updateOne: FeedbackSubmission.updateOne,
    post: axios.post,
  };
  const submission = makeSubmission();
  let claims = 0;
  let savedUpdate;
  let outbound;
  FeedbackSubmission.findOneAndUpdate = async () =>
    claims++ === 0 ? submission : null;
  FeedbackSubmission.updateOne = async (filter, update) => {
    savedUpdate = { filter, update };
    return { matchedCount: 1 };
  };
  axios.post = async (endpoint, payload, options) => {
    outbound = { endpoint, payload, options };
    return { status: 204, data: undefined };
  };
  t.after(() => {
    FeedbackSubmission.findOneAndUpdate = originals.findOneAndUpdate;
    FeedbackSubmission.updateOne = originals.updateOne;
    axios.post = originals.post;
  });

  await withDeliveryEnvironment(async (restoreEnvironment) => {
    t.after(restoreEnvironment);
    const processed = await processPendingFeedbackDeliveries(1);
    assert.equal(processed, 1);
    assert.equal(
      outbound.endpoint,
      "https://portfolio.example/api/integrations/feedback",
    );
    assert.deepEqual(outbound.payload, submission.deliveryPayload);
    assert.equal(
      outbound.options.headers["X-API-Key"],
      process.env.EXTERNAL_FEEDBACK_API_KEY,
    );
    assert.equal(
      outbound.options.headers["Idempotency-Key"],
      submission.feedbackId,
    );
    assert.equal(savedUpdate.update.$set.deliveryStatus, "accepted");
    assert.equal(savedUpdate.update.$set.deliveryLockUntil, null);
  });
});

test("delivery reschedules provider 5xx responses", async (t) => {
  const originals = {
    findOneAndUpdate: FeedbackSubmission.findOneAndUpdate,
    updateOne: FeedbackSubmission.updateOne,
    post: axios.post,
  };
  const submission = makeSubmission();
  let claims = 0;
  let savedUpdate;
  FeedbackSubmission.findOneAndUpdate = async () =>
    claims++ === 0 ? submission : null;
  FeedbackSubmission.updateOne = async (filter, update) => {
    savedUpdate = { filter, update };
    return { matchedCount: 1 };
  };
  axios.post = async () => ({ status: 503, data: {} });
  t.after(() => {
    FeedbackSubmission.findOneAndUpdate = originals.findOneAndUpdate;
    FeedbackSubmission.updateOne = originals.updateOne;
    axios.post = originals.post;
  });

  await withDeliveryEnvironment(async (restoreEnvironment) => {
    t.after(restoreEnvironment);
    await processPendingFeedbackDeliveries(1);
    assert.equal(savedUpdate.update.$set.deliveryStatus, "pending");
    assert.ok(savedUpdate.update.$set.nextDeliveryAt instanceof Date);
    assert.equal(savedUpdate.update.$set.deliveryLockUntil, null);
  });
});
