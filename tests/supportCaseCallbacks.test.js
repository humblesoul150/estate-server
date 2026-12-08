const assert = require("node:assert/strict");
const { test } = require("node:test");
const SupportCase = require("../models/supportCase");
const NotificationOutboxEvent = require("../models/notificationOutboxEvent");
const mongoose = require("mongoose");
const {
  applyExternalSupportCaseAction,
} = require("../controllers/supportCaseController");
const callbackAuth = require("../middleware/portfolioSupportCallbackAuthMiddleware");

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

test("Estate callback applies dashboard status, priority, and assignment idempotently", async (t) => {
  const originals = {
    findOne: SupportCase.findOne,
    updateOne: SupportCase.updateOne,
    findById: SupportCase.findById,
  };
  const supportCase = {
    _id: "local-case-id",
    caseId: "case_65aabbccddeeff0011223344",
    appliedExternalActions: [],
  };
  let actualUpdate;
  SupportCase.findOne = async () => supportCase;
  SupportCase.updateOne = async (filter, update) => {
    actualUpdate = { filter, update };
    supportCase.appliedExternalActions.push(...update.$addToSet.appliedExternalActions);
    return { modifiedCount: 1 };
  };
  SupportCase.findById = () => ({
    select: async () => supportCase,
  });
  t.after(() => {
    SupportCase.findOne = originals.findOne;
    SupportCase.updateOne = originals.updateOne;
    SupportCase.findById = originals.findById;
  });

  const actionId = "action_65aabbccddeeff0011223344";
  const res = response();
  await applyExternalSupportCaseAction(
    {
      params: { caseId: supportCase.caseId },
      body: {
        actionId,
        caseId: supportCase.caseId,
        action: "case.updated",
        changes: {
          status: "In progress",
          priority: "High",
          assignee: { id: "admin_1", name: "Support admin" },
        },
      },
      get: () => actionId,
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.applied, true);
  assert.deepEqual(actualUpdate.update.$set, {
    status: "In progress",
    priority: "high",
    assignee: { id: "admin_1", name: "Support admin" },
  });
  assert.deepEqual(actualUpdate.update.$addToSet, {
    appliedExternalActions: actionId,
  });
});

test("Portfolio support callback authentication fails closed and rejects reused integration keys", () => {
  const variables = [
    "PORTFOLIO_SUPPORT_CALLBACK_API_KEY",
    "INTEGRATION_API_KEY",
    "INTEGRATION_BAN_API_KEY",
    "EXTERNAL_SUPPORT_API_KEY",
    "ESTATE_ALLOW_LEGACY_INTEGRATIONS",
  ];
  const previous = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
  const key = "portfolio-to-estate-callback-key-with-32-bytes";
  const invoke = (provided) => {
    let nextCalled = false;
    const res = response();
    callbackAuth({ get: () => provided }, res, () => {
      nextCalled = true;
    });
    return { res, nextCalled };
  };
  try {
    process.env.PORTFOLIO_SUPPORT_CALLBACK_API_KEY = key;
    process.env.INTEGRATION_API_KEY = key;
    process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = "true";
    assert.equal(invoke(key).res.statusCode, 503);
    process.env.INTEGRATION_API_KEY = "different-read-key";
    assert.equal(invoke("wrong-callback-key").res.statusCode, 401);
    assert.equal(invoke(key).nextCalled, true);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("Estate callback stores a support reply once and queues a user notification", async (t) => {
  const originals = {
    findOne: SupportCase.findOne,
    updateOne: SupportCase.updateOne,
    startSession: mongoose.startSession,
    notificationFindOne: NotificationOutboxEvent.findOne,
    notificationCreate: NotificationOutboxEvent.create,
  };
  const supportCase = {
    _id: "local-case-id",
    caseId: "case_65aabbccddeeff0011223344",
    userId: new mongoose.Types.ObjectId(),
    appliedExternalActions: [],
    messages: [],
  };
  const query = () => ({
    session() {
      return this;
    },
    then(resolve, reject) {
      return Promise.resolve(supportCase).then(resolve, reject);
    },
  });
  let createdEvents = [];
  SupportCase.findOne = query;
  SupportCase.updateOne = async (filter, update) => {
    supportCase.appliedExternalActions.push(...update.$addToSet.appliedExternalActions);
    supportCase.messages.push(update.$push.messages);
    supportCase.status = update.$set.status;
    return { modifiedCount: 1 };
  };
  mongoose.startSession = async () => ({
    startTransaction() {},
    inTransaction: () => false,
    async commitTransaction() {},
    async abortTransaction() {},
    async endSession() {},
  });
  NotificationOutboxEvent.findOne = () => ({ session: async () => null });
  NotificationOutboxEvent.create = async (events) => {
    createdEvents = events;
    return events;
  };
  t.after(() => {
    SupportCase.findOne = originals.findOne;
    SupportCase.updateOne = originals.updateOne;
    mongoose.startSession = originals.startSession;
    NotificationOutboxEvent.findOne = originals.notificationFindOne;
    NotificationOutboxEvent.create = originals.notificationCreate;
  });

  const actionId = "action_65aabbccddeeff0011223344";
  const res = response();
  await applyExternalSupportCaseAction(
    {
      params: { caseId: supportCase.caseId },
      body: {
        actionId,
        caseId: supportCase.caseId,
        action: "message.created",
        message: {
          id: actionId,
          sender: "support",
          body: "We are reviewing your request.",
          createdAt: "2026-11-28T07:00:00.000Z",
        },
      },
      get: () => actionId,
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(supportCase.messages.length, 1);
  assert.equal(supportCase.messages[0].body, "We are reviewing your request.");
  assert.equal(supportCase.status, "In progress");
  assert.equal(createdEvents[0].type, "support_case_reply");
  assert.equal(createdEvents[0].payload.caseId, supportCase.caseId);
});
