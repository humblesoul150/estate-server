const assert = require("node:assert/strict");
const { test } = require("node:test");
const axios = require("axios");
const mongoose = require("mongoose");
const NotificationOutboxEvent = require("../models/notificationOutboxEvent");
const SupportCase = require("../models/supportCase");
const buildExternalSupportPayload = require("../utils/supportCasePayload");
const {
  processPendingSupportCaseDeliveries,
  _test: { isRetryable, nextRetryAt, MAX_ATTEMPTS },
} = require("../utils/supportCaseDelivery");

const withDeliveryEnvironment = (callback) => {
  const names = [
    "EXTERNAL_SUPPORT_ENDPOINT_URL",
    "EXTERNAL_SUPPORT_API_KEY",
    "INTEGRATION_API_KEY",
    "INTEGRATION_BAN_API_KEY",
    "NODE_ENV",
    "ESTATE_ALLOW_LEGACY_INTEGRATIONS",
  ];
  const previous = Object.fromEntries(
    names.map((name) => [name, process.env[name]]),
  );
  process.env.EXTERNAL_SUPPORT_ENDPOINT_URL =
    "https://pot.example/api/integrations/support/cases";
  process.env.EXTERNAL_SUPPORT_API_KEY =
    "support-delivery-test-key-with-at-least-32-bytes";
  process.env.INTEGRATION_API_KEY = "different-user-export-key";
  process.env.INTEGRATION_BAN_API_KEY = "different-ban-key";
  process.env.NODE_ENV = "test";
  process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = "true";
  return callback(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
};

const makeDeliveryCase = () => {
  const userId = new mongoose.Types.ObjectId();
  const createdAt = new Date("2026-12-01T10:00:00.000Z");
  return {
    _id: new mongoose.Types.ObjectId(),
    caseId: "case_65aabbccddeeff0011223344",
    userId,
    deliveryStatus: "sending",
    deliveryAttempts: 1,
    subject: "Unable to access my account",
    priority: "medium",
    user: {
      id: String(userId),
      firstName: "Ada",
      lastName: "Lovelace",
      email: "ada@example.com",
      phoneNumber: null,
      gender: null,
      avatar: null,
    },
    messages: [
      {
        id: "message_65aabbccddeeff0011223345",
        sender: "user",
        body: "I cannot sign in.",
        createdAt,
      },
    ],
    attachments: [],
    createdAt,
    updatedAt: createdAt,
  };
};

test("support delivery retries transient failures and bounds the backoff", () => {
  assert.equal(isRetryable({ externalStatus: 503 }), true);
  assert.equal(isRetryable({ externalStatus: 429 }), true);
  assert.equal(isRetryable({ externalStatus: 401 }), false);
  assert.equal(isRetryable({ status: 503 }), false);
  assert.equal(isRetryable(new Error("network unavailable")), true);
  assert.equal(
    nextRetryAt(1, 1000).getTime(),
    1000 + 30_000,
  );
  assert.equal(
    nextRetryAt(MAX_ATTEMPTS, 1000).getTime(),
    1000 + 60 * 60 * 1000,
  );
});

test("worker marks a case accepted only after Pot returns the validated contract", async (t) => {
  const originals = {
    findOneAndUpdate: SupportCase.findOneAndUpdate,
    updateOne: SupportCase.updateOne,
    findById: SupportCase.findById,
    findNotification: NotificationOutboxEvent.findOne,
    createNotification: NotificationOutboxEvent.create,
    startSession: mongoose.startSession,
    post: axios.post,
  };
  const supportCase = makeDeliveryCase();
  supportCase.deliveryPayload = buildExternalSupportPayload(supportCase);
  supportCase.updatedAt = new Date("2026-12-02T10:00:00.000Z");
  supportCase.messages.push({
    id: "reply_added_after_creation",
    sender: "support",
    body: "A support reply.",
    createdAt: new Date("2026-12-02T10:00:00.000Z"),
  });
  let claims = 0;
  let acceptanceUpdate;
  let queuedEvent;
  let outboundPayload;

  SupportCase.findOneAndUpdate = async () =>
    claims++ === 0 ? supportCase : null;
  SupportCase.updateOne = async (filter, update) => {
    acceptanceUpdate = { filter, update };
    return { matchedCount: 1 };
  };
  NotificationOutboxEvent.findOne = () => ({
    session: async () => null,
  });
  NotificationOutboxEvent.create = async (events) => {
    queuedEvent = events[0];
    return events;
  };
  mongoose.startSession = async () => ({
    startTransaction() {},
    inTransaction: () => false,
    async commitTransaction() {},
    async abortTransaction() {},
    async endSession() {},
  });
  axios.post = async (endpoint, payload) => {
    outboundPayload = payload;
    return {
      status: 201,
      data: {
        success: true,
        message: "Support case accepted.",
        case: { id: "support_123" },
      },
    };
  };

  t.after(() => {
    SupportCase.findOneAndUpdate = originals.findOneAndUpdate;
    SupportCase.updateOne = originals.updateOne;
    SupportCase.findById = originals.findById;
    NotificationOutboxEvent.findOne = originals.findNotification;
    NotificationOutboxEvent.create = originals.createNotification;
    mongoose.startSession = originals.startSession;
    axios.post = originals.post;
  });

  await withDeliveryEnvironment(async (restoreEnvironment) => {
    t.after(restoreEnvironment);
    const processed = await processPendingSupportCaseDeliveries(1);
    assert.equal(processed, 1);
    assert.equal(acceptanceUpdate.filter.deliveryStatus, "sending");
    assert.equal(
      acceptanceUpdate.update.$set.deliveryStatus,
      "accepted",
    );
    assert.equal(
      acceptanceUpdate.update.$set.externalCaseId,
      "support_123",
    );
    assert.deepEqual(
      outboundPayload,
      buildExternalSupportPayload({
        ...supportCase,
        messages: supportCase.deliveryPayload.messages,
        updatedAt: supportCase.createdAt,
      }),
    );
    assert.equal(queuedEvent.type, "support_case_created");
    assert.equal(
      queuedEvent.eventKey,
      `support-case-created:${supportCase.caseId}`,
    );
  });
});

test("worker reschedules temporary delivery failures", async (t) => {
  const originals = {
    findOneAndUpdate: SupportCase.findOneAndUpdate,
    updateOne: SupportCase.updateOne,
    post: axios.post,
  };
  const supportCase = makeDeliveryCase();
  let claims = 0;
  const failureUpdates = [];
  SupportCase.findOneAndUpdate = async () =>
    claims++ === 0 ? supportCase : null;
  SupportCase.updateOne = async (filter, update) => {
    failureUpdates.push({ filter, update });
    return { matchedCount: 1 };
  };
  axios.post = async () => ({
    status: 503,
    data: { success: false },
  });

  t.after(() => {
    SupportCase.findOneAndUpdate = originals.findOneAndUpdate;
    SupportCase.updateOne = originals.updateOne;
    axios.post = originals.post;
  });

  await withDeliveryEnvironment(async (restoreEnvironment) => {
    t.after(restoreEnvironment);
    await processPendingSupportCaseDeliveries(1);
    assert.equal(failureUpdates[0].update.$set.deliveryStatus, "pending");
    assert.ok(failureUpdates[0].update.$set.nextDeliveryAt instanceof Date);
    assert.equal(failureUpdates[0].update.$set.deliveryLockUntil, null);
    assert.equal(
      failureUpdates[0].update.$set.lastDeliveryError,
      "status:503",
    );
  });
});

test("worker marks a case failed after exhausting bounded attempts", async (t) => {
  const originals = {
    findOneAndUpdate: SupportCase.findOneAndUpdate,
    updateOne: SupportCase.updateOne,
    post: axios.post,
  };
  const supportCase = makeDeliveryCase();
  supportCase.deliveryAttempts = MAX_ATTEMPTS;
  let claims = 0;
  let failureUpdate;
  SupportCase.findOneAndUpdate = async () =>
    claims++ === 0 ? supportCase : null;
  SupportCase.updateOne = async (filter, update) => {
    failureUpdate = { filter, update };
    return { matchedCount: 1 };
  };
  axios.post = async () => ({
    status: 503,
    data: { success: false },
  });

  t.after(() => {
    SupportCase.findOneAndUpdate = originals.findOneAndUpdate;
    SupportCase.updateOne = originals.updateOne;
    axios.post = originals.post;
  });

  await withDeliveryEnvironment(async (restoreEnvironment) => {
    t.after(restoreEnvironment);
    await processPendingSupportCaseDeliveries(1);
    assert.equal(failureUpdate.update.$set.deliveryStatus, "failed");
    assert.equal(failureUpdate.update.$set.nextDeliveryAt, null);
    assert.equal(failureUpdate.update.$set.deliveryLockUntil, null);
  });
});
