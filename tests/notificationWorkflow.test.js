const assert = require("node:assert/strict");
const { test } = require("node:test");
const Notification = require("../models/notification");
const User = require("../models/user");
const DeviceToken = require("../models/deviceToken");
const notificationController = require("../controllers/notificationController");
const {
  EVENT_PREFERENCES,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  createNotification,
  getPreferenceField,
  isNotificationAllowed,
  shouldRetryAt,
  _test,
} = require("../utils/notificationService");
const { buildNotificationEmail } = require("../utils/notificationTemplates");

test("event categories map to role-scoped preferences", () => {
  assert.equal(getPreferenceField("admin", "property_submitted"), "adminPropertySubmissions");
  assert.equal(getPreferenceField("landlord", "property_approved"), "ownerPropertyStatusUpdates");
  assert.equal(getPreferenceField("propertyManager", "property_rejected"), "ownerPropertyStatusUpdates");
  assert.equal(getPreferenceField("user", "message_received"), "messageAndViewingUpdates");
  assert.equal(getPreferenceField("admin", "support_message_received"), "customerCareRequests");
  assert.equal(getPreferenceField("user", "support_message_received"), "customerCareUpdates");

  assert.equal(
    isNotificationAllowed("admin", { adminPropertySubmissions: false }, "property_submitted"),
    false,
  );
  assert.equal(
    isNotificationAllowed("landlord", { ownerPropertyStatusUpdates: false }, "property_approved"),
    false,
  );
  assert.equal(
    isNotificationAllowed("landlord", { notificationsEnabled: false }, "property_approved"),
    false,
  );
  assert.equal(
    isNotificationAllowed("user", { promotionalEmails: false }, "message_received"),
    true,
  );
});

test("typed email templates cover supported event types and escape untrusted content", () => {
  for (const type of Object.keys(EVENT_PREFERENCES)) {
    const email = buildNotificationEmail({ type, body: "Listing updated" }, "Estate");
    assert.ok(email?.subject);
    assert.ok(email.text.includes("Listing updated"));
    assert.ok(email.html.includes("Listing updated"));
  }
  const escaped = buildNotificationEmail(
    { type: "property_rejected", body: "<script>alert(1)</script>" },
    "Estate <App>",
  );
  assert.ok(!escaped.html.includes("<script>"));
  assert.ok(escaped.html.includes("&lt;script&gt;"));
  assert.ok(escaped.html.includes("Estate &lt;App&gt;"));
});

test("delivery retries use increasing capped backoff", () => {
  const now = 1_000_000;
  const firstDelay = shouldRetryAt(1, now).getTime() - now;
  const secondDelay = shouldRetryAt(2, now).getTime() - now;
  const exhaustedDelay = shouldRetryAt(100, now).getTime() - now;
  assert.equal(firstDelay, RETRY_BASE_MS);
  assert.ok(secondDelay >= firstDelay);
  assert.equal(exhaustedDelay, RETRY_MAX_MS);
});

test("Expo push payload includes the notification id for tap routing", async () => {
  const originalFetch = global.fetch;
  let payload;
  global.fetch = async (_url, options) => {
    payload = JSON.parse(options.body);
    return {
      ok: true,
      json: async () => ({ data: { status: "ok", id: "ticket-id" } }),
    };
  };
  try {
    await _test.sendExpoPush("ExpoPushToken[test]", {
      _id: "notification-id",
      title: "Property approved",
      body: "Your property was approved.",
      data: { propertyId: "property-id" },
    });
    assert.deepEqual(payload.data, {
      propertyId: "property-id",
      notificationId: "notification-id",
    });
  } finally {
    global.fetch = originalFetch;
  }
});

test("Expo push rejects malformed or unsuccessful ticket responses", async () => {
  const originalFetch = global.fetch;
  const responses = [
    { data: null },
    { data: { status: "pending", id: "ticket-id" } },
    { data: { status: "ok" } },
    { data: [{ status: "ok", id: "ticket-id" }, { status: "ok", id: "extra" }] },
    { data: { status: "error", message: "Invalid token" } },
  ];
  try {
    for (const body of responses) {
      global.fetch = async () => ({ ok: true, json: async () => body });
      await assert.rejects(
        _test.sendExpoPush("ExpoPushToken[test]", {
          _id: "notification-id",
          title: "Title",
          body: "Body",
        }),
      );
    }
    global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ status: "ok", id: "ticket-id" }] }) });
    assert.deepEqual(
      await _test.sendExpoPush("ExpoPushToken[test]", {
        _id: "notification-id",
        title: "Title",
        body: "Body",
      }),
      { sent: true },
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("notification creation honors the admin property-submission preference", async () => {
  const originals = {
    userFindById: User.findById,
    tokenFind: DeviceToken.find,
    notificationCreate: Notification.create,
    setImmediate: global.setImmediate,
  };
  let created = false;
  User.findById = () => ({
    select: async () => ({
      role: "admin",
      email: "admin@example.test",
      notificationPreferences: {
        notificationsEnabled: true,
        adminPropertySubmissions: false,
      },
    }),
  });
  DeviceToken.find = () => {
    throw new Error("device lookup should not happen when preferences suppress creation");
  };
  Notification.create = async () => {
    created = true;
  };
  global.setImmediate = () => 0;

  try {
    const result = await createNotification({
      recipientId: "admin-id",
      eventKey: "property-submitted:one",
      type: "property_submitted",
      title: "Property submitted",
      body: "Review needed",
    });
    assert.equal(result, null);
    assert.equal(created, false);
  } finally {
    User.findById = originals.userFindById;
    DeviceToken.find = originals.tokenFind;
    Notification.create = originals.notificationCreate;
    global.setImmediate = originals.setImmediate;
  }
});

test("service email respects email opt-out without treating marketing opt-in as consent", async () => {
  const originals = {
    userFindById: User.findById,
    tokenFind: DeviceToken.find,
    notificationCreate: Notification.create,
    setImmediate: global.setImmediate,
  };
  let payload;
  User.findById = () => ({
    select: async () => ({
      role: "user",
      email: "customer@example.test",
      notificationPreferences: {
        notificationsEnabled: true,
        emailNotifications: false,
        promotionalEmails: true,
        messageAndViewingUpdates: true,
      },
    }),
  });
  DeviceToken.find = () => ({ select: () => ({ lean: async () => [] }) });
  Notification.create = async (value) => {
    payload = value;
    return { _id: "notification-id", type: value.type, createdAt: new Date() };
  };
  global.setImmediate = () => 0;
  try {
    await createNotification({
      recipientId: "customer-id",
      eventKey: "message:one",
      type: "message_received",
      title: "New message",
      body: "A new message is available.",
    });
    assert.equal(payload.delivery.inApp.status, "sent");
    assert.equal(payload.delivery.email.status, "skipped");
    assert.equal(payload.delivery.email.reason, "email_preference_disabled");
  } finally {
    User.findById = originals.userFindById;
    DeviceToken.find = originals.tokenFind;
    Notification.create = originals.notificationCreate;
    global.setImmediate = originals.setImmediate;
  }
});

test("notification creation is idempotent and stores recipient delivery state", async () => {
  const originals = {
    userFindById: User.findById,
    tokenFind: DeviceToken.find,
    notificationCreate: Notification.create,
    notificationFindOne: Notification.findOne,
    setImmediate: global.setImmediate,
  };
  const createdDocument = {
    _id: "notification-id",
    createdAt: new Date(),
    type: "property_approved",
  };
  const payloads = [];
  let socketEvent;
  User.findById = () => ({
    select: async () => ({
      role: "landlord",
      email: "owner@example.test",
      notificationPreferences: {
        notificationsEnabled: true,
        emailNotifications: true,
        ownerPropertyStatusUpdates: true,
      },
    }),
  });
  DeviceToken.find = () => ({ select: () => ({ lean: async () => [] }) });
  Notification.create = async (payload) => {
    payloads.push(payload);
    return createdDocument;
  };
  Notification.findOne = async () => createdDocument;
  global.setImmediate = () => 0;

  try {
    const created = await createNotification({
      recipientId: "owner-id",
      eventKey: "property-approved:one",
      type: "property_approved",
      title: "Approved",
      body: "Property approved",
      app: {
        get: () => ({
          to: (room) => ({
            emit: (event, payload) => {
              socketEvent = { room, event, payload };
            },
          }),
        }),
      },
    });
    assert.equal(created, createdDocument);
    assert.equal(payloads[0].recipientId, "owner-id");
    assert.equal(payloads[0].category, "ownerPropertyStatusUpdates");
    assert.equal(payloads[0].delivery.inApp.status, "sent");
    assert.equal(payloads[0].delivery.email.status, "pending");
    assert.equal(payloads[0].delivery.push.status, "skipped");
    assert.deepEqual(socketEvent, {
      room: "user:owner-id",
      event: "notification:new",
      payload: { notificationId: "notification-id" },
    });

    Notification.create = async () => {
      const error = new Error("duplicate");
      error.code = 11000;
      throw error;
    };
    const duplicate = await createNotification({
      recipientId: "owner-id",
      eventKey: "property-approved:one",
      type: "property_approved",
      title: "Approved",
      body: "Property approved",
    });
    assert.equal(duplicate, createdDocument);
  } finally {
    User.findById = originals.userFindById;
    DeviceToken.find = originals.tokenFind;
    Notification.create = originals.notificationCreate;
    Notification.findOne = originals.notificationFindOne;
    global.setImmediate = originals.setImmediate;
  }
});

test("mark-as-read updates only the authenticated recipient's notification", async () => {
  const original = Notification.findOneAndUpdate;
  let filter;
  Notification.findOneAndUpdate = async (query) => {
    filter = query;
    return {
      _id: "notification-id",
      recipientId: "authenticated-user",
      type: "message_received",
      category: "messageAndViewingUpdates",
      title: "New message",
      body: "You have a message.",
      createdAt: new Date(),
      delivery: {},
    };
  };
  const response = {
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
  };
  try {
    await notificationController.markNotificationRead(
      {
        params: { notificationId: "507f1f77bcf86cd799439011" },
        user: { userId: "authenticated-user" },
      },
      response,
    );
    assert.equal(response.statusCode, 200);
    assert.equal(filter.recipientId, "authenticated-user");
    assert.equal(response.body.notification.id, "notification-id");
  } finally {
    Notification.findOneAndUpdate = original;
  }
});

test("clear-all deletes only notifications belonging to the authenticated recipient", async () => {
  const original = Notification.deleteMany;
  let filter;
  Notification.deleteMany = async (query) => {
    filter = query;
    return { deletedCount: 3 };
  };
  const response = {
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
  };
  try {
    await notificationController.deleteAllNotifications(
      { user: { userId: "authenticated-user" } },
      response,
    );
    assert.equal(response.statusCode, 200);
    assert.deepEqual(filter, { recipientId: "authenticated-user" });
    assert.deepEqual(response.body, { deletedCount: 3 });
  } finally {
    Notification.deleteMany = original;
  }
});

test("device registration returns and rotates a hashed logout cleanup credential", async () => {
  const originals = {
    findOne: DeviceToken.findOne,
    findOneAndUpdate: DeviceToken.findOneAndUpdate,
  };
  const updates = [];
  DeviceToken.findOne = () => ({ select: async () => ({ _id: "device-id" }) });
  DeviceToken.findOneAndUpdate = async (_filter, update) => {
    updates.push(update);
    return { _id: "device-id", platform: "ios", createdAt: new Date() };
  };
  const response = {
    statusCode: 0,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  try {
    await notificationController.registerDeviceToken(
      {
        body: { token: "ExpoPushToken[test]", platform: "ios" },
        user: { userId: "owner-id" },
      },
      response,
    );
    const first = response.body.cleanupCredential;
    assert.match(first, /^[A-Za-z0-9_-]{40,64}$/);
    assert.equal(response.body.deviceToken.id, "device-id");
    assert.notEqual(updates[0].$set.cleanupCredentialHash, first);
    assert.equal(
      updates[0].$set.cleanupCredentialHash,
      notificationController._test.hashCleanupCredential(first),
    );

    await notificationController.registerDeviceToken(
      {
        body: { token: "ExpoPushToken[test]", platform: "android" },
        user: { userId: "new-owner-id" },
      },
      response,
    );
    assert.notEqual(response.body.cleanupCredential, first);
    assert.equal(updates[1].$set.userId, "new-owner-id");
    assert.notEqual(
      updates[1].$set.cleanupCredentialHash,
      updates[0].$set.cleanupCredentialHash,
    );
  } finally {
    DeviceToken.findOne = originals.findOne;
    DeviceToken.findOneAndUpdate = originals.findOneAndUpdate;
  }
});

test("unauthenticated token cleanup uses a secret hash and hides invalid credentials", async () => {
  const originalDeleteOne = DeviceToken.deleteOne;
  const filters = [];
  DeviceToken.deleteOne = async (filter) => {
    filters.push(filter);
    return { deletedCount: 1 };
  };
  const responseFor = () => ({
    statusCode: 0,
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
  try {
    const invalidResponse = responseFor();
    await notificationController.cleanupDeviceToken(
      { body: { token: "ExpoPushToken[test]", cleanupCredential: "wrong" } },
      invalidResponse,
    );
    assert.deepEqual(invalidResponse.body, { removed: true });
    assert.equal(filters.length, 0);

    const unknownResponse = responseFor();
    await notificationController.cleanupDeviceToken(
      {
        body: {
          token: "ExpoPushToken[unknown]",
          cleanupCredential: "b".repeat(43),
        },
      },
      unknownResponse,
    );
    assert.deepEqual(unknownResponse.body, invalidResponse.body);

    const credential = "a".repeat(43);
    const validResponse = responseFor();
    await notificationController.cleanupDeviceToken(
      { body: { token: "ExpoPushToken[test]", cleanupCredential: credential } },
      validResponse,
    );
    assert.deepEqual(validResponse.body, { removed: true });
    assert.deepEqual(filters[1], {
      token: "ExpoPushToken[test]",
      cleanupCredentialHash:
        notificationController._test.hashCleanupCredential(credential),
    });
  } finally {
    DeviceToken.deleteOne = originalDeleteOne;
  }
});

test("inbox pagination uses an owned before id and returns the client cursor shape", async () => {
  const originals = {
    find: Notification.find,
    findOne: Notification.findOne,
    countDocuments: Notification.countDocuments,
  };
  const cursorId = "507f1f77bcf86cd799439011";
  const rowId = "507f1f77bcf86cd799439012";
  const createdAt = new Date("2026-01-02T03:04:05.000Z");
  let filter;
  let requestedLimit;
  Notification.findOne = () => ({
    select: () => ({
      lean: async () => ({ _id: cursorId, createdAt }),
    }),
  });
  Notification.find = (query) => {
    filter = query;
    return {
      sort() {
        return this;
      },
      limit(value) {
        requestedLimit = value;
        return this;
      },
      lean: async () => [{
        _id: rowId,
        type: "property_approved",
        category: "ownerPropertyStatusUpdates",
        title: "Approved",
        body: "Listing approved",
        data: { propertyId: "property-id" },
        createdAt,
        readAt: null,
        delivery: {},
      }],
    };
  };
  Notification.countDocuments = async () => 4;
  const response = {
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
  };
  try {
    await notificationController.listNotifications(
      {
        user: { userId: "authenticated-user" },
        query: { before: cursorId },
      },
      response,
    );
    assert.equal(response.statusCode, 200);
    assert.equal(requestedLimit, 51);
    assert.equal(filter.recipientId, "authenticated-user");
    assert.deepEqual(filter.$or, [
      { createdAt: { $lt: createdAt } },
      { createdAt, _id: { $lt: cursorId } },
    ]);
    assert.equal(response.body.notifications[0].id, rowId);
    assert.equal(response.body.notifications[0]._id, rowId);
    assert.equal(response.body.unreadCount, 4);
    assert.equal(response.body.nextCursor, null);
  } finally {
    Notification.find = originals.find;
    Notification.findOne = originals.findOne;
    Notification.countDocuments = originals.countDocuments;
  }
});
