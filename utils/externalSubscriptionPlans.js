const axios = require("axios");
const { findPortfolioAppIntegration } = require("./portfolioAppIntegrations");

const MAX_RESPONSE_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const PLAN_INTERVALS = new Set(["Monthly", "Yearly", "One-time"]);
const PLAN_CURRENCIES = new Set(["USD", "EUR", "GBP", "KES"]);
const PLAN_STATUSES = new Set(["Draft", "Active", "Archived"]);

const externalError = (code, statusCode, message, externalStatus) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  if (externalStatus !== undefined) error.externalStatus = externalStatus;
  return error;
};

const validatePlan = (plan, portfolioAppId) => {
  if (
    !plan ||
    typeof plan !== "object" ||
    Array.isArray(plan) ||
    typeof plan.appId !== "string" ||
    plan.appId.toLowerCase() !== portfolioAppId.toLowerCase() ||
    typeof plan.status !== "string" ||
    !PLAN_STATUSES.has(plan.status)
  ) {
    throw externalError(
      "PORTFOLIO_PLANS_INVALID_RESPONSE",
      502,
      "Portfolio returned an invalid subscription plan.",
    );
  }
  if (plan.status !== "Active") return null;
  if (
    typeof plan.id !== "string" ||
    !plan.id.trim() ||
    typeof plan.name !== "string" ||
    !plan.name.trim() ||
    plan.name.length > 100 ||
    !PLAN_INTERVALS.has(plan.interval) ||
    typeof plan.price !== "number" ||
    !Number.isFinite(plan.price) ||
    plan.price < 0 ||
    Math.round(plan.price * 100) !== plan.price * 100 ||
    !PLAN_CURRENCIES.has(plan.currency) ||
    !Array.isArray(plan.limits) ||
    plan.limits.length > 20 ||
    plan.limits.some(
      (limit) =>
        typeof limit !== "string" ||
        !limit.trim() ||
        limit.length > 120,
    )
  ) {
    throw externalError(
      "PORTFOLIO_PLANS_INVALID_RESPONSE",
      502,
      "Portfolio returned an invalid active subscription plan.",
    );
  }

  return {
    id: plan.id,
    name: plan.name,
    interval: plan.interval,
    price: plan.price,
    currency: plan.currency,
    status: "Active",
    limits: plan.limits,
  };
};

const validateExternalSubscriptionPlansResponse = (
  response,
  portfolioAppId,
) => {
  const body = response?.data;
  if (
    response?.status !== 200 ||
    !body ||
    typeof body !== "object" ||
    body.success !== true ||
    !body.data ||
    typeof body.data !== "object" ||
    !Array.isArray(body.data.plans)
  ) {
    throw externalError(
      "PORTFOLIO_PLANS_INVALID_RESPONSE",
      502,
      "Portfolio returned an unexpected subscription plans response.",
      response?.status,
    );
  }

  return body.data.plans
    .map((plan) => validatePlan(plan, portfolioAppId))
    .filter(Boolean);
};

const getExternalSubscriptionPlans = async (portfolioAppId) => {
  const appIntegration = findPortfolioAppIntegration(portfolioAppId);
  const plansApiKey = appIntegration?.portfolioApiKey;
  if (!appIntegration || !plansApiKey) {
    throw externalError(
      "PORTFOLIO_PLANS_INTEGRATION_NOT_CONFIGURED",
      503,
      "The Portfolio subscription plans integration is not configured for this app.",
    );
  }

  let response;
  try {
    response = await axios.get(
      `${appIntegration.portfolioApiBaseUrl}/api/integrations/plans`,
      {
        headers: {
          Accept: "application/json",
          "X-API-Key": plansApiKey,
        },
        timeout: REQUEST_TIMEOUT_MS,
        maxContentLength: MAX_RESPONSE_BYTES,
        maxRedirects: 0,
        validateStatus: () => true,
      },
    );
  } catch (error) {
    throw externalError(
      "PORTFOLIO_PLANS_UPSTREAM_UNAVAILABLE",
      503,
      "Portfolio subscription plans are temporarily unavailable.",
    );
  }

  if (response?.status !== 200) {
    throw externalError(
      "PORTFOLIO_PLANS_UPSTREAM_REJECTED",
      502,
      "Portfolio rejected the subscription plans request.",
      response?.status,
    );
  }

  return validateExternalSubscriptionPlansResponse(response, portfolioAppId);
};

module.exports = {
  getExternalSubscriptionPlans,
  validateExternalSubscriptionPlansResponse,
};
