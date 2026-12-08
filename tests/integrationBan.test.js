const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Users = require("../models/user");
const UserBanAudit = require("../models/userBanAudit");
const { banUser, unbanUser } = require("../controllers/integrationController");
const integrationBanAuthMiddleware = require("../middleware/integrationBanAuthMiddleware");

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

const createSession = () => {
  let active = false;
  return {
    get active() {
      return active;
    },
    startTransaction() {
      active = true;
    },
    async commitTransaction() {
      active = false;
    },
    async abortTransaction() {
      active = false;
    },
    inTransaction() {
      return active;
    },
    async endSession() {},
  };
};

const mockUserQueries = (user) => {
  let update;
  const query = () => ({
    select() {
      return this;
    },
    session: async () => user,
  });
  Users.findById = query;
  Users.updateOne = async (filter, updateDocument, options) => {
    update = { filter, updateDocument, options };
    const values = updateDocument.$set;
    user.isBanned = {
      status: values["isBanned.status"],
      reason: values["isBanned.reason"],
    };
    if (values.isLoggedIn !== undefined) user.isLoggedIn = values.isLoggedIn;
    if (values.isOnline !== undefined) user.isOnline = values.isOnline;
    if (values.lastSeen !== undefined) user.lastSeen = values.lastSeen;
    return { matchedCount: 1 };
  };
  return () => update;
};

test("ban endpoint uses a distinct integration key", () => {
  const originalReadKey = process.env.INTEGRATION_API_KEY;
  const originalBanKey = process.env.INTEGRATION_BAN_API_KEY;
  const invoke = (key) => {
    let nextCalled = false;
    const res = response();
    integrationBanAuthMiddleware(
      { get: () => key },
      res,
      () => {
        nextCalled = true;
      },
    );
    return { res, nextCalled };
  };

  try {
    process.env.INTEGRATION_API_KEY =
      "read-only-key-with-more-than-thirty-two-bytes";
    process.env.INTEGRATION_BAN_API_KEY =
      "separate-ban-key-with-more-than-thirty-two-bytes";

    assert.equal(
      invoke(process.env.INTEGRATION_API_KEY).res.statusCode,
      401,
    );
    assert.equal(
      invoke(process.env.INTEGRATION_BAN_API_KEY).nextCalled,
      true,
    );
    process.env.INTEGRATION_BAN_API_KEY = process.env.INTEGRATION_API_KEY;
    assert.equal(invoke(process.env.INTEGRATION_BAN_API_KEY).res.statusCode, 503);
  } finally {
    if (originalReadKey === undefined) delete process.env.INTEGRATION_API_KEY;
    else process.env.INTEGRATION_API_KEY = originalReadKey;
    if (originalBanKey === undefined) {
      delete process.env.INTEGRATION_BAN_API_KEY;
    } else {
      process.env.INTEGRATION_BAN_API_KEY = originalBanKey;
    }
  }
});

test("ban routes reject read-only credentials and validate write requests", async (t) => {
  const originalReadKey = process.env.INTEGRATION_API_KEY;
  const originalBanKey = process.env.INTEGRATION_BAN_API_KEY;
  const originalLegacySetting = process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS;
  process.env.INTEGRATION_API_KEY =
    "read-only-route-key-with-more-than-thirty-two-bytes";
  process.env.INTEGRATION_BAN_API_KEY =
    "separate-write-route-key-with-more-than-thirty-two-bytes";
  process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = "true";

  const express = require("express");
  const http = require("node:http");
  const app = express();
  app.use(express.json());
  app.use("/v1", require("../routes/integrationRoutes"));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(async () => {
    if (originalReadKey === undefined) delete process.env.INTEGRATION_API_KEY;
    else process.env.INTEGRATION_API_KEY = originalReadKey;
    if (originalBanKey === undefined) {
      delete process.env.INTEGRATION_BAN_API_KEY;
    } else {
      process.env.INTEGRATION_BAN_API_KEY = originalBanKey;
    }
    if (originalLegacySetting === undefined) {
      delete process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS;
    } else {
      process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = originalLegacySetting;
    }
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  const url = `http://127.0.0.1:${port}/v1/users/${new mongoose.Types.ObjectId()}/ban`;
  const readKeyResponse = await fetch(url, {
    method: "PUT",
    headers: {
      "X-API-Key": process.env.INTEGRATION_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ reason: "Policy violation" }),
  });
  assert.equal(readKeyResponse.status, 401);

  const missingReasonResponse = await fetch(url, {
    method: "PUT",
    headers: {
      "X-API-Key": process.env.INTEGRATION_BAN_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
  });
  assert.equal(missingReasonResponse.status, 400);
});

test("ban supports admin targets and atomically audits before disconnecting sockets", async (t) => {
  const originalStartSession = mongoose.startSession;
  const originalFindById = Users.findById;
  const originalUpdateOne = Users.updateOne;
  const originalAuditCreate = UserBanAudit.create;
  const session = createSession();
  mongoose.startSession = async () => session;
  const user = {
    _id: new mongoose.Types.ObjectId(),
    role: "admin",
    isBanned: { status: false, reason: null },
    isLoggedIn: true,
    isOnline: true,
  };
  const getUpdate = mockUserQueries(user);
  const auditEvents = [];
  UserBanAudit.create = async (events, options) => {
    auditEvents.push({ events, options });
  };
  const disconnects = [];
  t.after(() => {
    mongoose.startSession = originalStartSession;
    Users.findById = originalFindById;
    Users.updateOne = originalUpdateOne;
    UserBanAudit.create = originalAuditCreate;
  });

  const invalidRes = response();
  await banUser(
    { params: { userId: String(user._id) }, body: {} },
    invalidRes,
  );
  assert.equal(invalidRes.statusCode, 400);
  assert.equal(auditEvents.length, 0);

  const res = response();
  await banUser(
    {
      params: { userId: String(user._id) },
      body: { reason: "Repeated policy violations" },
      app: {
        get: () => ({
          in(room) {
            return {
              disconnectSockets(force) {
                disconnects.push({ room, force });
              },
            };
          },
        }),
      },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.userId, String(user._id));
  assert.ok(res.body.requestId);
  assert.deepEqual(res.body.isBanned, { status: true });
  assert.equal(user.isBanned.status, true);
  assert.equal(user.isBanned.reason, "Repeated policy violations");
  assert.equal(user.isLoggedIn, false);
  assert.equal(user.isOnline, false);
  assert.deepEqual(getUpdate().updateDocument.$set["isBanned.status"], true);
  assert.equal(auditEvents.length, 1);
  assert.equal(auditEvents[0].events[0].action, "ban");
  assert.equal(auditEvents[0].events[0].actor, "integration-api");
  assert.ok(auditEvents[0].events[0].requestId);
  assert.equal(auditEvents[0].options.session, session);
  assert.deepEqual(disconnects, [
    { room: `user:${String(user._id)}`, force: true },
  ]);
});

test("repeated ban requests are idempotent but retry socket disconnection", async (t) => {
  const originalStartSession = mongoose.startSession;
  const originalFindById = Users.findById;
  const originalUpdateOne = Users.updateOne;
  const originalAuditCreate = UserBanAudit.create;
  mongoose.startSession = async () => createSession();
  const user = {
    _id: new mongoose.Types.ObjectId(),
    isBanned: { status: true, reason: "Existing reason" },
  };
  const getUpdate = mockUserQueries(user);
  let auditCount = 0;
  UserBanAudit.create = async () => {
    auditCount += 1;
  };
  let disconnectCount = 0;
  t.after(() => {
    mongoose.startSession = originalStartSession;
    Users.findById = originalFindById;
    Users.updateOne = originalUpdateOne;
    UserBanAudit.create = originalAuditCreate;
  });

  const res = response();
  await banUser(
    {
      params: { userId: String(user._id) },
      body: { reason: "A new reason is ignored for an already active ban" },
      app: {
        get: () => ({
          in() {
            return { disconnectSockets: () => (disconnectCount += 1) };
          },
        }),
      },
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(user.isBanned.reason, "Existing reason");
  assert.equal(getUpdate(), undefined);
  assert.equal(auditCount, 0);
  assert.equal(disconnectCount, 1);
});

test("unban accepts an optional reason and clears current ban details", async (t) => {
  const originalStartSession = mongoose.startSession;
  const originalFindById = Users.findById;
  const originalUpdateOne = Users.updateOne;
  const originalAuditCreate = UserBanAudit.create;
  mongoose.startSession = async () => createSession();
  const user = {
    _id: new mongoose.Types.ObjectId(),
    isBanned: { status: true, reason: "Prior reason" },
  };
  mockUserQueries(user);
  let auditEvent;
  UserBanAudit.create = async (events) => {
    auditEvent = events[0];
  };
  t.after(() => {
    mongoose.startSession = originalStartSession;
    Users.findById = originalFindById;
    Users.updateOne = originalUpdateOne;
    UserBanAudit.create = originalAuditCreate;
  });

  const res = response();
  await unbanUser(
    { params: { userId: String(user._id) } },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(user.isBanned.status, false);
  assert.equal(user.isBanned.reason, null);
  assert.equal(auditEvent.action, "unban");
  assert.equal(auditEvent.previousStatus, true);
  assert.equal(auditEvent.reason, null);
});

test("ban endpoint rejects malformed IDs and unknown payload fields", async () => {
  const invalidIdRes = response();
  await banUser(
    { params: { userId: "invalid-id" }, body: { reason: "Valid reason" } },
    invalidIdRes,
  );
  assert.equal(invalidIdRes.statusCode, 400);

  const unknownFieldRes = response();
  await banUser(
    {
      params: { userId: new mongoose.Types.ObjectId().toString() },
      body: { reason: "Valid reason", role: "admin" },
    },
    unknownFieldRes,
  );
  assert.equal(unknownFieldRes.statusCode, 400);

  const emptyReasonRes = response();
  await banUser(
    {
      params: { userId: new mongoose.Types.ObjectId().toString() },
      body: { reason: "   " },
    },
    emptyReasonRes,
  );
  assert.equal(emptyReasonRes.statusCode, 400);

  const oversizedReasonRes = response();
  await banUser(
    {
      params: { userId: new mongoose.Types.ObjectId().toString() },
      body: { reason: "x".repeat(501) },
    },
    oversizedReasonRes,
  );
  assert.equal(oversizedReasonRes.statusCode, 400);
});

test("ban returns not found without creating an audit event", async (t) => {
  const originalStartSession = mongoose.startSession;
  const originalFindById = Users.findById;
  const originalAuditCreate = UserBanAudit.create;
  const session = createSession();
  mongoose.startSession = async () => session;
  Users.findById = () => ({
    select() {
      return this;
    },
    session: async () => null,
  });
  let auditCreated = false;
  UserBanAudit.create = async () => {
    auditCreated = true;
  };
  t.after(() => {
    mongoose.startSession = originalStartSession;
    Users.findById = originalFindById;
    UserBanAudit.create = originalAuditCreate;
  });

  const res = response();
  await banUser(
    {
      params: { userId: new mongoose.Types.ObjectId().toString() },
      body: { reason: "Policy violation" },
    },
    res,
  );

  assert.equal(res.statusCode, 404);
  assert.equal(session.inTransaction(), false);
  assert.equal(auditCreated, false);
});

test("ban reports when active sockets cannot be disconnected after commit", async (t) => {
  const originalStartSession = mongoose.startSession;
  const originalFindById = Users.findById;
  const originalUpdateOne = Users.updateOne;
  const originalAuditCreate = UserBanAudit.create;
  mongoose.startSession = async () => createSession();
  const user = {
    _id: new mongoose.Types.ObjectId(),
    isBanned: { status: false },
  };
  mockUserQueries(user);
  UserBanAudit.create = async () => {};
  t.after(() => {
    mongoose.startSession = originalStartSession;
    Users.findById = originalFindById;
    Users.updateOne = originalUpdateOne;
    UserBanAudit.create = originalAuditCreate;
  });

  const res = response();
  await banUser(
    {
      params: { userId: String(user._id) },
      body: { reason: "Policy violation" },
      app: {
        get: () => ({
          in() {
            throw new Error("socket server unavailable");
          },
        }),
      },
    },
    res,
  );

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "BAN_APPLIED_SESSION_DISCONNECT_FAILED");
  assert.equal(user.isBanned.status, true);
});

test("audit failure aborts the ban transaction and returns an explicit error", async (t) => {
  const originalStartSession = mongoose.startSession;
  const originalFindById = Users.findById;
  const originalUpdateOne = Users.updateOne;
  const originalAuditCreate = UserBanAudit.create;
  const session = createSession();
  const abortTransaction = session.abortTransaction;
  let aborted = false;
  session.abortTransaction = async () => {
    aborted = true;
    await abortTransaction.call(session);
  };
  mongoose.startSession = async () => session;
  const user = {
    _id: new mongoose.Types.ObjectId(),
    isBanned: { status: false },
  };
  mockUserQueries(user);
  UserBanAudit.create = async () => {
    throw new Error("audit database unavailable");
  };
  t.after(() => {
    mongoose.startSession = originalStartSession;
    Users.findById = originalFindById;
    Users.updateOne = originalUpdateOne;
    UserBanAudit.create = originalAuditCreate;
  });

  const res = response();
  await banUser(
    {
      params: { userId: String(user._id) },
      body: { reason: "Policy violation" },
      app: { get: () => ({}) },
    },
    res,
  );

  assert.equal(res.statusCode, 500);
  assert.equal(aborted, true);
});
