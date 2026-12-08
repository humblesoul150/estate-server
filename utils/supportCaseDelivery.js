const SupportCase = require("../models/supportCase");
const logger = require("../configs/logger");
const buildExternalSupportPayload = require("./supportCasePayload");
const {
  enqueueNotificationEvent,
  withNotificationTransaction,
} = require("./notificationOutbox");
const {
  getExternalSupportConfig,
  postExternalSupportCase,
} = require("./externalSupportIntegration");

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

const observedStatus = (error) =>
  remoteStatus(error) || Number(error.status) || null;

const isRetryable = (error) => {
  const status = remoteStatus(error);
  if (status) return status === 408 || status === 429 || status >= 500;
  return !error.status;
};

const claimNextSupportCase = (now) =>
  SupportCase.findOneAndUpdate(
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

const persistAcceptance = async (supportCase, result, app) =>
  withNotificationTransaction(async (session) => {
    const updateResult = await SupportCase.updateOne(
      {
        _id: supportCase._id,
        deliveryStatus: "sending",
        deliveryAttempts: supportCase.deliveryAttempts,
      },
      {
        $set: {
          deliveryStatus: "accepted",
          externalCaseId: result.externalCaseId,
          externalResponseMessage: result.message,
          lastDeliveryError: null,
          deliveryLockUntil: null,
          nextDeliveryAt: null,
        },
      },
      { session },
    );

    if (updateResult.matchedCount !== 1) {
      const current = await SupportCase.findById(supportCase._id)
        .session(session)
        .lean();
      if (current?.deliveryStatus === "accepted") return;
      throw new Error("Support case acceptance state was not saved.");
    }

    await enqueueNotificationEvent(session, {
      eventKey: `support-case-created:${supportCase.caseId}`,
      type: "support_case_created",
      payload: {
        userId: String(supportCase.userId),
        caseId: supportCase.caseId,
        externalCaseId: result.externalCaseId,
        subject: supportCase.subject,
      },
    });
  }, app);

const recordDeliveryFailure = async (supportCase, error) => {
  const retryable = isRetryable(error);
  const terminal =
    !retryable || supportCase.deliveryAttempts >= MAX_ATTEMPTS;
  const status = observedStatus(error);

  await SupportCase.updateOne(
    {
      _id: supportCase._id,
      deliveryStatus: "sending",
      deliveryAttempts: supportCase.deliveryAttempts,
    },
    {
      $set: {
        deliveryStatus: terminal ? "failed" : "pending",
        nextDeliveryAt: terminal
          ? null
          : nextRetryAt(supportCase.deliveryAttempts),
        deliveryLockUntil: null,
        lastDeliveryError: `status:${status || error.code || "network"}`,
      },
    },
  );

  logger.error("Support case delivery attempt failed", {
    caseId: supportCase.caseId,
    attempt: supportCase.deliveryAttempts,
    terminal,
    externalStatus: status,
    message: error.message,
  });
};

const deliverSupportCase = async (supportCase, app) => {
  try {
    const config = getExternalSupportConfig(supportCase.portfolioAppId);
    const result = await postExternalSupportCase(
      supportCase.deliveryPayload || buildExternalSupportPayload(supportCase),
      supportCase.caseId,
      config,
    );
    await persistAcceptance(supportCase, result, app);
    return "accepted";
  } catch (error) {
    await recordDeliveryFailure(supportCase, error);
    return "failed";
  }
};

const processPendingSupportCaseDeliveries = async (batchSize = 10, app) => {
  const limit = Math.min(Math.max(Number(batchSize) || 1, 1), 100);
  let processed = 0;
  for (let index = 0; index < limit; index += 1) {
    const supportCase = await claimNextSupportCase(new Date());
    if (!supportCase) break;
    await deliverSupportCase(supportCase, app);
    processed += 1;
  }
  return processed;
};

const startSupportCaseDeliveryWorker = (app) => {
  const intervalMs = Math.max(
    1000,
    Number(process.env.SUPPORT_CASE_DELIVERY_INTERVAL_MS) || 5000,
  );
  const timer = setInterval(() => {
    processPendingSupportCaseDeliveries(20, app).catch((error) =>
      logger.error("Support case delivery scan failed", {
        message: error.message,
      }),
    );
  }, intervalMs);
  timer.unref?.();
  setImmediate(() => {
    processPendingSupportCaseDeliveries(20, app).catch((error) =>
      logger.error("Initial support case delivery scan failed", {
        message: error.message,
      }),
    );
  });
  return timer;
};

module.exports = {
  processPendingSupportCaseDeliveries,
  startSupportCaseDeliveryWorker,
  _test: {
    claimNextSupportCase,
    isRetryable,
    nextRetryAt,
    MAX_ATTEMPTS,
    LEASE_MS,
  },
};
