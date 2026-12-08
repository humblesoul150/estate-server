const FeedbackSubmission = require("../models/feedbackSubmission");
const logger = require("../configs/logger");
const {
  getExternalFeedbackConfig,
  postExternalFeedback,
} = require("./externalFeedbackIntegration");

const LEASE_MS = 60 * 1000;
const MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 30 * 1000;
const RETRY_MAX_MS = 60 * 60 * 1000;

const nextRetryAt = (attempts, now = Date.now()) =>
  new Date(
    now +
      Math.min(
        RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
        RETRY_MAX_MS,
      ),
  );

const remoteStatus = (error) =>
  Number(error.externalStatus || error.response?.status) || null;

const isRetryable = (error) => {
  const status = remoteStatus(error);
  if (status) return status === 408 || status === 429 || status >= 500;
  return true;
};

const claimNextFeedbackSubmission = (now) =>
  FeedbackSubmission.findOneAndUpdate(
    {
      $or: [
        {
          deliveryStatus: "pending",
          $or: [
            { nextDeliveryAt: null },
            { nextDeliveryAt: { $lte: now } },
          ],
        },
        {
          deliveryStatus: "sending",
          deliveryLockUntil: { $lte: now },
        },
      ],
    },
    {
      $set: {
        deliveryStatus: "sending",
        deliveryLockUntil: new Date(now.getTime() + LEASE_MS),
        nextDeliveryAt: null,
      },
      $inc: { deliveryAttempts: 1 },
    },
    { new: true, sort: { createdAt: 1 } },
  );

const recordDeliveryFailure = async (submission, error) => {
  const retryable = isRetryable(error);
  const terminal = !retryable || submission.deliveryAttempts >= MAX_ATTEMPTS;
  const status = remoteStatus(error);

  await FeedbackSubmission.updateOne(
    {
      _id: submission._id,
      deliveryStatus: "sending",
      deliveryAttempts: submission.deliveryAttempts,
    },
    {
      $set: {
        deliveryStatus: terminal ? "failed" : "pending",
        nextDeliveryAt: terminal
          ? null
          : nextRetryAt(submission.deliveryAttempts),
        deliveryLockUntil: null,
        lastDeliveryError: `status:${status || error.code || "network"}`,
      },
    },
  );

  logger.error("Feedback delivery attempt failed", {
    feedbackId: submission.feedbackId,
    attempt: submission.deliveryAttempts,
    terminal,
    externalStatus: status,
    code: error.code,
  });
};

const deliverFeedbackSubmission = async (submission) => {
  let result;
  try {
    const config = getExternalFeedbackConfig(submission.portfolioAppId);
    result = await postExternalFeedback(
      submission.deliveryPayload,
      submission.feedbackId,
      config,
    );
  } catch (error) {
    await recordDeliveryFailure(submission, error);
    return "failed";
  }

  const updateResult = await FeedbackSubmission.updateOne(
    {
      _id: submission._id,
      deliveryStatus: "sending",
      deliveryAttempts: submission.deliveryAttempts,
    },
    {
      $set: {
        deliveryStatus: "accepted",
        lastDeliveryError: null,
        deliveryLockUntil: null,
        nextDeliveryAt: null,
      },
    },
  );
  if (updateResult.matchedCount !== 1) {
    logger.warn("Feedback delivery acceptance could not be recorded", {
      feedbackId: submission.feedbackId,
      status: result.status,
    });
  }
  return "accepted";
};

const processPendingFeedbackDeliveries = async (batchSize = 10) => {
  const limit = Math.min(Math.max(Number(batchSize) || 1, 1), 100);
  let processed = 0;
  for (let index = 0; index < limit; index += 1) {
    const submission = await claimNextFeedbackSubmission(new Date());
    if (!submission) break;
    await deliverFeedbackSubmission(submission);
    processed += 1;
  }
  return processed;
};

const startFeedbackDeliveryWorker = () => {
  const intervalMs = Math.max(
    1000,
    Number(process.env.FEEDBACK_DELIVERY_INTERVAL_MS) || 5000,
  );
  const timer = setInterval(() => {
    processPendingFeedbackDeliveries(20).catch((error) =>
      logger.error("Feedback delivery scan failed", { message: error.message }),
    );
  }, intervalMs);
  timer.unref?.();
  setImmediate(() => {
    processPendingFeedbackDeliveries(20).catch((error) =>
      logger.error("Initial feedback delivery scan failed", {
        message: error.message,
      }),
    );
  });
  return timer;
};

module.exports = {
  processPendingFeedbackDeliveries,
  startFeedbackDeliveryWorker,
  _test: {
    claimNextFeedbackSubmission,
    isRetryable,
    nextRetryAt,
    MAX_ATTEMPTS,
    LEASE_MS,
  },
};
