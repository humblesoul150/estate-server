const mongoose = require("mongoose");
const Users = require("../models/user");
const logger = require("../configs/logger");
const resolveUserPortfolioAppId = require("../utils/resolveUserPortfolioApp");
const {
  createExternalSubscription,
  getExternalCurrentSubscription,
  getExternalSubscriptionHistory,
  requestExternalPlanChange,
} = require("../utils/externalSubscriptions");

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;

const apiError = (statusCode, code, message) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
};

const assertAllowedBody = (body, allowedFields) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw apiError(400, "INVALID_REQUEST", "Request body must be an object.");
  }
  if (Object.keys(body).some((field) => !allowedFields.includes(field))) {
    throw apiError(400, "INVALID_REQUEST", "Request contains an unsupported field.");
  }
};

const validatePlanId = (planId) => {
  if (typeof planId !== "string" || !OBJECT_ID_PATTERN.test(planId)) {
    throw apiError(400, "INVALID_PLAN_ID", "Plan ID is invalid.");
  }
  return planId;
};

const validateIdempotencyKey = (req) => {
  const key = req.get("Idempotency-Key");
  if (typeof key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw apiError(400, "IDEMPOTENCY_KEY_REQUIRED", "A valid Idempotency-Key header is required.");
  }
  return key;
};

const loadContext = async (req) => {
  const userId = req.user?.userId;
  if (!mongoose.isValidObjectId(userId)) {
    throw apiError(401, "AUTHENTICATION_REQUIRED", "Authentication required.");
  }
  const user = await Users.findById(userId).select("_id portfolioAppId");
  if (!user) {
    throw apiError(401, "AUTHENTICATION_REQUIRED", "Authentication required.");
  }
  const portfolioAppId = await resolveUserPortfolioAppId(user);
  if (!portfolioAppId) {
    const configured = Boolean(process.env.PORTFOLIO_APP_INTEGRATIONS_JSON);
    throw apiError(
      configured ? 409 : 503,
      configured ? "APP_ASSOCIATION_REQUIRED" : "APP_INTEGRATION_NOT_CONFIGURED",
      configured
        ? "Your account must be assigned to an app before managing subscriptions."
        : "Subscriptions are not configured for this app.",
    );
  }
  return { externalUserId: String(user._id), portfolioAppId };
};

const respondWithError = (res, error, action) => {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  if (statusCode >= 500) {
    logger.error(`Subscription ${action} failed`, {
      code: error?.code || "UNKNOWN_ERROR",
      externalStatus: error?.externalStatus,
      statusCode,
    });
  }
  return res.status(statusCode).json({
    success: false,
    code: error?.code || "SUBSCRIPTION_REQUEST_FAILED",
    message:
      statusCode === 500
        ? "Could not complete the subscription request."
        : error.message,
  });
};

exports.createUserSubscription = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    assertAllowedBody(req.body, ["planId"]);
    const planId = validatePlanId(req.body.planId);
    const idempotencyKey = validateIdempotencyKey(req);
    const context = await loadContext(req);
    const subscription = await createExternalSubscription(
      context.portfolioAppId,
      context.externalUserId,
      planId,
      idempotencyKey,
    );
    if (!subscription) {
      throw apiError(502, "PORTFOLIO_SUBSCRIPTIONS_INVALID_RESPONSE", "Portfolio did not return a subscription record.");
    }
    return res.status(201).json({ success: true, subscription });
  } catch (error) {
    return respondWithError(res, error, "creation");
  }
};

exports.getCurrentUserSubscription = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const context = await loadContext(req);
    const subscription = await getExternalCurrentSubscription(
      context.portfolioAppId,
      context.externalUserId,
    );
    return res.status(200).json({ success: true, subscription });
  } catch (error) {
    return respondWithError(res, error, "retrieval");
  }
};

exports.listUserSubscriptionHistory = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const context = await loadContext(req);
    const rawLimit = req.query.limit === undefined ? "20" : req.query.limit;
    const limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw apiError(400, "INVALID_LIMIT", "Limit must be an integer from 1 to 50.");
    }
    const cursor = req.query.cursor;
    if (cursor !== undefined && (typeof cursor !== "string" || !OBJECT_ID_PATTERN.test(cursor))) {
      throw apiError(400, "INVALID_CURSOR", "Subscription history cursor is invalid.");
    }
    const history = await getExternalSubscriptionHistory(
      context.portfolioAppId,
      context.externalUserId,
      limit,
      cursor,
    );
    return res.status(200).json({ success: true, ...history });
  } catch (error) {
    return respondWithError(res, error, "history retrieval");
  }
};

exports.requestUserSubscriptionPlanChange = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    assertAllowedBody(req.body, ["planId"]);
    const planId = validatePlanId(req.body.planId);
    const subscriptionId = req.params.subscriptionId;
    if (typeof subscriptionId !== "string" || !OBJECT_ID_PATTERN.test(subscriptionId)) {
      throw apiError(400, "INVALID_SUBSCRIPTION_ID", "Subscription ID is invalid.");
    }
    const idempotencyKey = validateIdempotencyKey(req);
    const context = await loadContext(req);
    const subscription = await requestExternalPlanChange(
      context.portfolioAppId,
      subscriptionId,
      context.externalUserId,
      planId,
      idempotencyKey,
    );
    if (!subscription) {
      throw apiError(502, "PORTFOLIO_SUBSCRIPTIONS_INVALID_RESPONSE", "Portfolio did not return a subscription record.");
    }
    return res.status(200).json({ success: true, subscription });
  } catch (error) {
    return respondWithError(res, error, "plan change");
  }
};
