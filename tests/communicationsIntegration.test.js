const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const CommunicationCampaign = require("../models/communicationCampaign");
const CommunicationCampaignRecipient = require("../models/communicationCampaignRecipient");
const Conversation = require("../models/converation");
const DeviceToken = require("../models/deviceToken");
const Notification = require("../models/notification");
const User = require("../models/user");
const communicationAuth = require("../middleware/communicationsIntegrationAuthMiddleware");
const { requireCommunicationApp } = require("../middleware/communicationAppBinding");
const { createAnnouncement } = require("../controllers/communicationsIntegrationController");
const { buildAudienceQuery } = require("../utils/communicationCampaigns");
const { createNotification } = require("../utils/notificationService");
const { notifyMessageReceived } = require("../utils/notificationEvents");
const rejectReadOnlyConversationWrite = require("../middleware/rejectReadOnlyConversationWrite");

const response = () => ({
  statusCode: 200,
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

test("communications integration credential is separate from user-export and ban credentials", () => {
  const keys = [
    "PORTFOLIO_COMMUNICATIONS_API_KEY",
    "INTEGRATION_API_KEY",
    "INTEGRATION_BAN_API_KEY",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const secret = "communications-integration-secret-with-32-bytes";
  try {
    process.env.PORTFOLIO_COMMUNICATIONS_API_KEY = secret;
    process.env.INTEGRATION_API_KEY = "distinct-user-export-secret-value";
    process.env.INTEGRATION_BAN_API_KEY = "distinct-ban-secret-value";
    let nextCalled = false;
    const req = { get: () => secret };
    const authorized = response();
    communicationAuth(req, authorized, () => { nextCalled = true; });
    assert.equal(nextCalled, true);

    process.env.PORTFOLIO_COMMUNICATIONS_API_KEY = process.env.INTEGRATION_API_KEY;
    const misconfigured = response();
    communicationAuth(req, misconfigured, () => assert.fail("Misconfigured credential must fail closed"));
    assert.equal(misconfigured.statusCode, 503);
  } finally {
    keys.forEach((key) => {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    });
  }
});

test("communications credential is bound to the configured portfolio app", () => {
  const previous = process.env.PORTFOLIO_COMMUNICATIONS_APP_ID;
  process.env.PORTFOLIO_COMMUNICATIONS_APP_ID = "65aabbccddeeff0011223344";
  try {
    const req = { body: { appId: "65aabbccddeeff0011223345" } };
    const res = response();
    requireCommunicationApp(req, res, () => assert.fail("Mismatched app binding must fail"));
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, "COMMUNICATIONS_APP_MISMATCH");
  } finally {
    if (previous === undefined) delete process.env.PORTFOLIO_COMMUNICATIONS_APP_ID;
    else process.env.PORTFOLIO_COMMUNICATIONS_APP_ID = previous;
  }
});

test("audience query combines explicit IDs, verification, active-account and cursor constraints", () => {
  const id = new mongoose.Types.ObjectId();
  const cursor = new mongoose.Types.ObjectId();
  const query = buildAudienceQuery({
    userIds: [id],
    verification: "unverified",
    activeOnly: true,
    subscriptionStatus: "any",
  }, cursor);
  assert.deepEqual(query, {
    role: { $ne: "admin" },
    _id: { $in: [id], $gt: cursor },
    isVerified: { $ne: true },
    "isBanned.status": { $ne: true },
  });
});

test("campaign delivery statistics read the current notification delivery states", async () => {
  const originalAggregate = CommunicationCampaignRecipient.aggregate;
  const campaignId = new mongoose.Types.ObjectId();
  let pipeline;
  CommunicationCampaignRecipient.aggregate = async (stages) => {
    pipeline = stages;
    return [{
      _id: campaignId,
      processed: 1,
      emailQueued: 0,
      emailSent: 1,
      emailSkipped: 0,
    }];
  };
  try {
    const stats = await require("../utils/communicationCampaigns")
      .readCommunicationStats([campaignId]);
    assert.equal(stats.get(String(campaignId)).emailSent, 1);
    assert.equal(pipeline[1].$lookup.from, Notification.collection.name);
    assert.equal(pipeline[3].$set.effectiveDelivery.email.$ifNull[0], "$currentDelivery.email.status");
  } finally {
    CommunicationCampaignRecipient.aggregate = originalAggregate;
  }
});

test("admin direct messages create a branded Estate Team notification", async () => {
  const originals = {
    readyState: mongoose.connection.readyState,
    findById: User.findById,
    find: DeviceToken.find,
    create: Notification.create,
    setImmediate: global.setImmediate,
  };
  let created;
  mongoose.connection.readyState = 1;
  global.setImmediate = () => 0;
  User.findById = () => ({
    select: async () => ({
      role: "user",
      email: "member@example.test",
      notificationPreferences: {},
    }),
  });
  DeviceToken.find = () => ({
    select() {
      return { lean: async () => [] };
    },
  });
  Notification.create = async (document) => {
    created = document;
    return { _id: new mongoose.Types.ObjectId(), ...document };
  };
  try {
    await notifyMessageReceived(
      { _id: "conversation-id", type: "admin_direct", participants: ["recipient-id"] },
      { _id: "message-id" },
      "ffffffffffffffffffffffff",
      "recipient-id",
      null,
    );
    assert.equal(created.recipientId, "recipient-id");
    assert.equal(created.title, "Message from Estate Team");
    assert.equal(created.delivery.inApp.status, "sent");
    assert.equal(created.delivery.push.reason, "no_registered_device");
  } finally {
    mongoose.connection.readyState = originals.readyState;
    User.findById = originals.findById;
    DeviceToken.find = originals.find;
    Notification.create = originals.create;
    global.setImmediate = originals.setImmediate;
  }
});

test("subscriber audience is rejected until Estate has an active-subscription data source", async () => {
  const req = {
    body: {
      appId: "65aabbccddeeff0011223344",
      title: "An update",
      body: "Important information",
      channels: ["in_app"],
      audience: {
        userIds: [],
        verification: "any",
        activeOnly: false,
        subscriptionStatus: "active",
      },
      actorId: "admin-id",
      actorName: "Admin",
    },
    get: () => "announcement-key-1",
    communicationAppId: "65aabbccddeeff0011223344",
  };
  const res = response();
  await createAnnouncement(req, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "SUBSCRIPTION_FILTER_UNAVAILABLE");
});

test("announcement email requires verification and both email preferences", async () => {
  const originals = {
    findById: User.findById,
    find: DeviceToken.find,
    create: Notification.create,
    findOne: Notification.findOne,
    setImmediate: global.setImmediate,
  };
  let user = {
    role: "user",
    email: "member@example.test",
    isVerified: false,
    notificationPreferences: {
      notificationsEnabled: true,
      emailNotifications: true,
      promotionalEmails: true,
    },
  };
  let created;
  global.setImmediate = () => 0;
  User.findById = () => ({ select: async () => user });
  DeviceToken.find = () => ({
    select() {
      return { lean: async () => [] };
    },
  });
  Notification.create = async (document) => {
    created = { _id: new mongoose.Types.ObjectId(), ...document };
    return created;
  };
  Notification.findOne = async () => created;
  try {
    await createNotification({
      recipientId: "65aabbccddeeff0011223344",
      eventKey: "announcement:test-unverified",
      type: "announcement",
      title: "Update",
      body: "Body",
      channels: ["email"],
    });
    assert.equal(created.delivery.email.status, "skipped");
    assert.equal(created.delivery.email.reason, "email_verification_required");

    user = { ...user, isVerified: true, notificationPreferences: { ...user.notificationPreferences, promotionalEmails: false } };
    await createNotification({
      recipientId: "65aabbccddeeff0011223344",
      eventKey: "announcement:test-no-consent",
      type: "announcement",
      title: "Update",
      body: "Body",
      channels: ["email"],
    });
    assert.equal(created.delivery.email.status, "skipped");
    assert.equal(created.delivery.email.reason, "email_consent_required");

    user.notificationPreferences.promotionalEmails = true;
    await createNotification({
      recipientId: "65aabbccddeeff0011223344",
      eventKey: "announcement:test-consented",
      type: "announcement",
      title: "Update",
      body: "Body",
      channels: ["email"],
    });
    assert.equal(created.delivery.email.status, "pending");
  } finally {
    Object.assign(User, { findById: originals.findById });
    Object.assign(DeviceToken, { find: originals.find });
    Object.assign(Notification, { create: originals.create, findOne: originals.findOne });
    global.setImmediate = originals.setImmediate;
  }
});

test("read-only direct conversation writes are rejected before attachment parsing", async () => {
  const originalFindOne = Conversation.findOne;
  Conversation.findOne = () => ({
    select: async () => ({ type: "admin_direct" }),
  });
  try {
    const req = {
      params: { conversationId: "65aabbccddeeff0011223344" },
      user: { userId: "65aabbccddeeff0011223345" },
    };
    const res = response();
    let nextCalled = false;
    await rejectReadOnlyConversationWrite(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, "CONVERSATION_READ_ONLY");
  } finally {
    Conversation.findOne = originalFindOne;
  }
});

test("idempotency key cannot silently change campaign content", async () => {
  const originalFindOne = CommunicationCampaign.findOne;
  CommunicationCampaign.findOne = async () => ({
    payloadHash: "different-payload-digest",
  });
  try {
    const req = {
      body: {
        appId: "65aabbccddeeff0011223344",
        title: "An update",
        body: "Message",
        channels: ["in_app"],
        audience: { userIds: [], verification: "any", activeOnly: false, subscriptionStatus: "any" },
        actorId: "admin-id",
      },
      get: () => "same-key",
      communicationAppId: "65aabbccddeeff0011223344",
    };
    const res = response();
    await createAnnouncement(req, res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, "IDEMPOTENCY_CONFLICT");
  } finally {
    CommunicationCampaign.findOne = originalFindOne;
  }
});
