const mongoose = require("mongoose");
const NotificationOutboxEvent = require("../models/notificationOutboxEvent");
const logger = require("../configs/logger");

const PROCESSING_STALE_MS = 5 * 60 * 1000;
const RETRY_BASE_MS = Math.max(
  1000,
  Number(process.env.NOTIFICATION_OUTBOX_RETRY_BASE_MS) || 30_000,
);
const RETRY_MAX_MS = Math.max(
  RETRY_BASE_MS,
  Number(process.env.NOTIFICATION_OUTBOX_RETRY_MAX_MS) || 3_600_000,
);

const withSession = (query, session) =>
  session && typeof query?.session === "function" ? query.session(session) : query;

const withNotificationTransaction = async (work, app, options = {}) => {
  const session = await mongoose.startSession();
  let transactionStarted = false;
  const beginTransaction = () => {
    if (transactionStarted) return;
    session.startTransaction();
    transactionStarted = true;
  };
  try {
    if (!options.deferStart) beginTransaction();
    const result = await work(session, beginTransaction);
    if (!transactionStarted) beginTransaction();
    await session.commitTransaction();
    if (app) {
      setImmediate(() => {
        processPendingNotificationEvents(100, app).catch((error) =>
          logger.error("Notification outbox scan failed", { message: error.message }),
        );
      });
    }
    return result;
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    throw error;
  } finally {
    await session.endSession();
  }
};

const enqueueNotificationEvent = async (session, event) => {
  if (!session) throw new Error("A MongoDB transaction session is required.");
  const existing = await withSession(NotificationOutboxEvent.findOne({
    eventKey: event.eventKey,
  }), session);
  if (existing) return existing;
  const [created] = await NotificationOutboxEvent.create(
    [{
      eventKey: event.eventKey,
      type: event.type,
      payload: event.payload,
      status: "pending",
    }],
    { session },
  );
  return created;
};

const nextRetryAt = (attempts, now = Date.now()) =>
  new Date(now + Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS));

const claimNextEvent = (now) =>
  NotificationOutboxEvent.findOneAndUpdate(
    {
      $or: [
        {
          status: { $in: ["pending", "failed"] },
          $or: [
            { nextAttemptAt: null },
            { nextAttemptAt: { $lte: now } },
          ],
        },
        {
          status: "processing",
          lockedAt: { $lte: new Date(now.getTime() - PROCESSING_STALE_MS) },
        },
      ],
    },
    {
      $set: { status: "processing", lockedAt: now, nextAttemptAt: null },
      $inc: { attempts: 1 },
    },
    { new: true, sort: { createdAt: 1 } },
  );

const processNotificationOutboxEvent = async (outboxEvent, app) => {
  const { processNotificationOutboxEvent: processEvent } =
    require("./notificationEvents");
  await processEvent(outboxEvent, app);
};

const processPendingNotificationEvents = async (batchSize = 100, app) => {
  const limit = Math.min(Math.max(Number(batchSize) || 100, 1), 500);
  let processed = 0;
  for (let index = 0; index < limit; index += 1) {
    const now = new Date();
    const event = await claimNextEvent(now);
    if (!event) break;
    try {
      await processNotificationOutboxEvent(event, app);
      await NotificationOutboxEvent.updateOne(
        { _id: event._id, status: "processing" },
        {
          $set: {
            status: "processed",
            processedAt: new Date(),
            lockedAt: null,
            lastError: null,
          },
        },
      );
      processed += 1;
    } catch (error) {
      await NotificationOutboxEvent.updateOne(
        { _id: event._id, status: "processing" },
        {
          $set: {
            status: "failed",
            nextAttemptAt: nextRetryAt(event.attempts),
            lockedAt: null,
            lastError: String(error?.message || "Notification event processing failed").slice(0, 500),
          },
        },
      );
      logger.error("Notification outbox event processing failed", {
        eventId: String(event._id),
        eventKey: event.eventKey,
        message: error.message,
      });
    }
  }
  return processed;
};

const startNotificationOutboxWorker = (app) => {
  const intervalMs = Math.max(
    1000,
    Number(process.env.NOTIFICATION_OUTBOX_WORKER_INTERVAL_MS) || 30_000,
  );
  const timer = setInterval(() => {
    processPendingNotificationEvents(100, app).catch((error) =>
      logger.error("Notification outbox scan failed", { message: error.message }),
    );
  }, intervalMs);
  timer.unref?.();
  return timer;
};

module.exports = {
  enqueueNotificationEvent,
  processPendingNotificationEvents,
  startNotificationOutboxWorker,
  withNotificationTransaction,
  withSession,
  _test: { claimNextEvent, nextRetryAt, PROCESSING_STALE_MS },
};
