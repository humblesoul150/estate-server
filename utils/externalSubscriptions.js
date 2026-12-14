const axios = require("axios");
const { findPortfolioAppIntegration } = require("./portfolioAppIntegrations");

const MAX_RESPONSE_BYTES = 512 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const SUBSCRIPTION_STATUSES = new Set([
  "Active",
  "PendingPayment",
  "Expired",
  "Cancelled",
]);
const PAYMENT_STATUSES = new Set(["not_integrated", "pending", "paid", "failed"]);
const PLAN_INTERVALS = new Set(["Monthly", "Yearly", "One-time"]);

const externalError = (code, statusCode, message, externalStatus) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  if (externalStatus !== undefined) error.externalStatus = externalStatus;
  return error;
};

const isDateOrNull = (value) =>
  value === null ||
  (typeof value === "string" &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value);
const isDateString = (value) =>
  typeof value === "string" &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString() === value;

const validatePlanSnapshot = (plan) =>
  plan &&
  typeof plan === "object" &&
  !Array.isArray(plan) &&
  typeof plan.planId === "string" &&
  OBJECT_ID_PATTERN.test(plan.planId) &&
  typeof plan.name === "string" &&
  plan.name.length > 0 &&
  plan.name.length <= 100 &&
  PLAN_INTERVALS.has(plan.interval) &&
  Number.isInteger(plan.tierRank) &&
  plan.tierRank >= 0 &&
  plan.tierRank <= 1000 &&
  typeof plan.price === "number" &&
  Number.isFinite(plan.price) &&
  plan.price >= 0 &&
  ["USD", "EUR", "GBP", "KES"].includes(plan.currency) &&
  Array.isArray(plan.limits) &&
  plan.limits.length <= 20 &&
  plan.limits.every(
    (limit) => typeof limit === "string" && limit.length > 0 && limit.length <= 120,
  );

const validateSubscription = (subscription) => {
  if (
    !subscription ||
    typeof subscription !== "object" ||
    Array.isArray(subscription) ||
    typeof subscription.id !== "string" ||
    !OBJECT_ID_PATTERN.test(subscription.id) ||
    !SUBSCRIPTION_STATUSES.has(subscription.status) ||
    !PAYMENT_STATUSES.has(subscription.paymentStatus) ||
    typeof subscription.planId !== "string" ||
    !OBJECT_ID_PATTERN.test(subscription.planId) ||
    !validatePlanSnapshot(subscription.plan) ||
    !isDateString(subscription.requestedAt) ||
    !isDateString(subscription.startedAt) ||
    !isDateString(subscription.currentPeriodStart) ||
    !isDateOrNull(subscription.currentPeriodEnd) ||
    !isDateOrNull(subscription.endedAt) ||
    !isDateString(subscription.createdAt) ||
    !Array.isArray(subscription.changeHistory) ||
    !subscription.changeHistory.every(
      (change) =>
        change &&
        typeof change === "object" &&
        validatePlanSnapshot(change.fromPlan) &&
        validatePlanSnapshot(change.toPlan) &&
        ["Upgrade", "Downgrade"].includes(change.changeType) &&
        isDateString(change.changedAt),
    )
  ) {
    throw externalError(
      "PORTFOLIO_SUBSCRIPTIONS_INVALID_RESPONSE",
      502,
      "Portfolio returned an invalid subscription record.",
    );
  }
  if (subscription.pendingPlanChange !== null) {
    const pending = subscription.pendingPlanChange;
    if (
      !pending ||
      typeof pending !== "object" ||
      typeof pending.planId !== "string" ||
      !OBJECT_ID_PATTERN.test(pending.planId) ||
      !validatePlanSnapshot(pending.plan) ||
      !["Upgrade", "Downgrade"].includes(pending.changeType) ||
      !["PendingPayment", "Scheduled"].includes(pending.status) ||
      !isDateString(pending.requestedAt) ||
      !isDateOrNull(pending.effectiveAt)
    ) {
      throw externalError(
        "PORTFOLIO_SUBSCRIPTIONS_INVALID_RESPONSE",
        502,
        "Portfolio returned an invalid pending plan change.",
      );
    }
  }
  return subscription;
};

const validateSubscriptionEnvelope = (response) => {
  const body = response?.data;
  const subscription = body?.data?.subscription;
  if (
    (response?.status !== 200 && response?.status !== 201) ||
    !body ||
    body.success !== true ||
    !body.data ||
    typeof body.data !== "object" ||
    !Object.prototype.hasOwnProperty.call(body.data, "subscription")
  ) {
    throw externalError(
      "PORTFOLIO_SUBSCRIPTIONS_INVALID_RESPONSE",
      502,
      "Portfolio returned an unexpected subscription response.",
      response?.status,
    );
  }
  if (subscription === null) return null;
  return validateSubscription(subscription);
};

const validateHistoryEnvelope = (response) => {
  const body = response?.data;
  const records = body?.data?.subscriptions;
  const nextCursor = body?.data?.nextCursor;
  if (
    response?.status !== 200 ||
    !body ||
    body.success !== true ||
    !Array.isArray(records) ||
    records.length > 50 ||
    (nextCursor !== null && (typeof nextCursor !== "string" || !OBJECT_ID_PATTERN.test(nextCursor)))
  ) {
    throw externalError(
      "PORTFOLIO_SUBSCRIPTIONS_INVALID_RESPONSE",
      502,
      "Portfolio returned an unexpected subscription history response.",
      response?.status,
    );
  }
  return {
    subscriptions: records.map(validateSubscription),
    nextCursor,
  };
};

const getIntegration = (portfolioAppId) => {
  const appIntegration = findPortfolioAppIntegration(portfolioAppId);
  if (!appIntegration || !appIntegration.portfolioApiKey) {
    throw externalError(
      "PORTFOLIO_SUBSCRIPTIONS_INTEGRATION_NOT_CONFIGURED",
      503,
      "The Portfolio subscription integration is not configured for this app.",
    );
  }
  return appIntegration;
};

const requestPortfolio = async (portfolioAppId, method, path, options = {}) => {
  const appIntegration = getIntegration(portfolioAppId);
  try {
    return await axios.request({
      method,
      url: `${appIntegration.portfolioApiBaseUrl}/api/integrations/subscriptions${path}`,
      params: options.params,
      data: options.data,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-API-Key": appIntegration.portfolioApiKey,
        ...(options.idempotencyKey
          ? { "Idempotency-Key": options.idempotencyKey }
          : {}),
      },
      timeout: REQUEST_TIMEOUT_MS,
      maxContentLength: MAX_RESPONSE_BYTES,
      maxBodyLength: 32 * 1024,
      maxRedirects: 0,
      validateStatus: () => true,
    });
  } catch {
    throw externalError(
      "PORTFOLIO_SUBSCRIPTIONS_UPSTREAM_UNAVAILABLE",
      503,
      "Portfolio subscriptions are temporarily unavailable.",
    );
  }
};

const handleNonSuccessResponse = (response) => {
  if (response?.status >= 200 && response.status < 300) return;
  const upstreamMessage =
    typeof response?.data?.message === "string" ? response.data.message : null;
  const statusCode =
    response?.status >= 400 && response.status < 500 ? response.status : 502;
  throw externalError(
    "PORTFOLIO_SUBSCRIPTIONS_UPSTREAM_REJECTED",
    statusCode,
    upstreamMessage || "Portfolio rejected the subscription request.",
    response?.status,
  );
};

const createExternalSubscription = async (
  portfolioAppId,
  externalUserId,
  planId,
  idempotencyKey,
) => {
  const response = await requestPortfolio(
    portfolioAppId,
    "POST",
    "",
    { data: { externalUserId, planId }, idempotencyKey },
  );
  handleNonSuccessResponse(response);
  return validateSubscriptionEnvelope(response);
};

const getExternalCurrentSubscription = async (portfolioAppId, externalUserId) => {
  const response = await requestPortfolio(portfolioAppId, "GET", "/current", {
    params: { externalUserId },
  });
  handleNonSuccessResponse(response);
  return validateSubscriptionEnvelope(response);
};

const getExternalSubscriptionHistory = async (
  portfolioAppId,
  externalUserId,
  limit,
  cursor,
) => {
  const response = await requestPortfolio(portfolioAppId, "GET", "/history", {
    params: { externalUserId, limit, ...(cursor ? { cursor } : {}) },
  });
  handleNonSuccessResponse(response);
  return validateHistoryEnvelope(response);
};

const requestExternalPlanChange = async (
  portfolioAppId,
  subscriptionId,
  externalUserId,
  planId,
  idempotencyKey,
) => {
  const response = await requestPortfolio(
    portfolioAppId,
    "POST",
    `/${encodeURIComponent(subscriptionId)}/plan-change`,
    { data: { externalUserId, planId }, idempotencyKey },
  );
  handleNonSuccessResponse(response);
  return validateSubscriptionEnvelope(response);
};

module.exports = {
  createExternalSubscription,
  getExternalCurrentSubscription,
  getExternalSubscriptionHistory,
  requestExternalPlanChange,
};
