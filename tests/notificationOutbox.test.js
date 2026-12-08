const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const NotificationOutboxEvent = require("../models/notificationOutboxEvent");
const logger = require("../configs/logger");
const {
  enqueueNotificationEvent,
  processPendingNotificationEvents,
  withNotificationTransaction,
} = require("../utils/notificationOutbox");

test("notification outbox writes enlist in the active transaction", async () => {
  const originals = {
    startSession: mongoose.startSession,
    findOne: NotificationOutboxEvent.findOne,
    create: NotificationOutboxEvent.create,
  };
  const calls = [];
  const session = {
    active: false,
    startTransaction() {
      calls.push("start");
      this.active = true;
    },
    inTransaction() {
      return this.active;
    },
    async commitTransaction() {
      calls.push("commit");
      this.active = false;
    },
    async abortTransaction() {
      calls.push("abort");
      this.active = false;
    },
    async endSession() {
      calls.push("end");
    },
  };
  mongoose.startSession = async () => session;
  NotificationOutboxEvent.findOne = (filter) => ({
    session: async (receivedSession) => {
      calls.push(["find", filter, receivedSession]);
      return null;
    },
  });
  NotificationOutboxEvent.create = async (docs, options) => {
    calls.push(["create", docs, options.session]);
    return [{ _id: "outbox-id", ...docs[0] }];
  };
  try {
    const result = await withNotificationTransaction(async (transaction) => {
      assert.equal(transaction, session);
      return enqueueNotificationEvent(transaction, {
        eventKey: "message:message-id",
        type: "message_received",
        payload: { messageId: "message-id" },
      });
    });
    assert.equal(result._id, "outbox-id");
    assert.equal(calls[0], "start");
    assert.equal(calls[1][2], session);
    assert.equal(calls[2][2], session);
    assert.equal(calls[3], "commit");
    assert.equal(calls[4], "end");
  } finally {
    mongoose.startSession = originals.startSession;
    NotificationOutboxEvent.findOne = originals.findOne;
    NotificationOutboxEvent.create = originals.create;
  }
});

test("notification transactions can begin after preparation work", async () => {
  const originalStartSession = mongoose.startSession;
  const calls = [];
  const session = {
    active: false,
    startTransaction() {
      calls.push("start");
      this.active = true;
    },
    inTransaction() {
      return this.active;
    },
    async commitTransaction() {
      calls.push("commit");
      this.active = false;
    },
    async abortTransaction() {
      this.active = false;
    },
    async endSession() {
      calls.push("end");
    },
  };
  mongoose.startSession = async () => session;
  try {
    await withNotificationTransaction(async (transaction, beginTransaction) => {
      assert.equal(transaction.inTransaction(), false);
      calls.push("prepare");
      beginTransaction();
      calls.push("write");
    }, null, { deferStart: true });
    assert.deepEqual(calls, ["prepare", "start", "write", "commit", "end"]);
  } finally {
    mongoose.startSession = originalStartSession;
  }
});

test("outbox failure aborts the transaction instead of losing the event", async () => {
  const originals = {
    startSession: mongoose.startSession,
    findOne: NotificationOutboxEvent.findOne,
    create: NotificationOutboxEvent.create,
  };
  const calls = [];
  const session = {
    active: false,
    startTransaction() {
      this.active = true;
    },
    inTransaction() {
      return this.active;
    },
    async commitTransaction() {
      calls.push("commit");
    },
    async abortTransaction() {
      calls.push("abort");
      this.active = false;
    },
    async endSession() {
      calls.push("end");
    },
  };
  mongoose.startSession = async () => session;
  NotificationOutboxEvent.findOne = () => ({ session: async () => null });
  NotificationOutboxEvent.create = async () => {
    throw new Error("outbox unavailable");
  };
  try {
    await assert.rejects(
      withNotificationTransaction((transaction) =>
        enqueueNotificationEvent(transaction, {
          eventKey: "property-saved:event",
          type: "property_saved",
          payload: {},
        }),
      ),
      /outbox unavailable/,
    );
    assert.deepEqual(calls, ["abort", "end"]);
  } finally {
    mongoose.startSession = originals.startSession;
    NotificationOutboxEvent.findOne = originals.findOne;
    NotificationOutboxEvent.create = originals.create;
  }
});

test("outbox event keys are idempotent and failed processing remains retryable", async () => {
  const originals = {
    findOne: NotificationOutboxEvent.findOne,
    create: NotificationOutboxEvent.create,
    findOneAndUpdate: NotificationOutboxEvent.findOneAndUpdate,
    updateOne: NotificationOutboxEvent.updateOne,
    loggerError: logger.error,
  };
  const existing = { _id: "existing-event", eventKey: "property-saved:event" };
  let createCount = 0;
  NotificationOutboxEvent.findOne = () => ({
    session: async () => existing,
  });
  NotificationOutboxEvent.create = async () => {
    createCount += 1;
    return [];
  };
  let claimed = false;
  NotificationOutboxEvent.findOneAndUpdate = async () => {
    if (claimed) return null;
    claimed = true;
    return {
      _id: "bad-event",
      eventKey: "unknown:event",
      type: "unknown_type",
      payload: {},
      attempts: 1,
    };
  };
  let failureUpdate;
  NotificationOutboxEvent.updateOne = async (filter, update) => {
    failureUpdate = { filter, update };
  };
  logger.error = () => {};
  try {
    const session = {};
    assert.equal(
      await enqueueNotificationEvent(session, {
        eventKey: "property-saved:event",
        type: "property_saved",
        payload: {},
      }),
      existing,
    );
    assert.equal(createCount, 0);

    assert.equal(await processPendingNotificationEvents(3), 0);
    assert.equal(failureUpdate.filter._id, "bad-event");
    assert.equal(failureUpdate.update.$set.status, "failed");
    assert.ok(failureUpdate.update.$set.nextAttemptAt > new Date());
    assert.match(failureUpdate.update.$set.lastError, /Unknown notification outbox event/);
  } finally {
    NotificationOutboxEvent.findOne = originals.findOne;
    NotificationOutboxEvent.create = originals.create;
    NotificationOutboxEvent.findOneAndUpdate = originals.findOneAndUpdate;
    NotificationOutboxEvent.updateOne = originals.updateOne;
    logger.error = originals.loggerError;
  }
});
