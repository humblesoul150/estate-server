const assert = require("node:assert/strict");
const { test } = require("node:test");
const axios = require("axios");
const mongoose = require("mongoose");
const Users = require("../models/user");
const logger = require("../configs/logger");
const {
  getUserSubscriptionPlans,
} = require("../controllers/subscriptionPlanController");

const response = () => ({
  statusCode: null,
  headers: {},
  body: null,
  set(name, value) {
    this.headers[name] = value;
    return this;
  },
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const integrationEntry = (portfolioAppId, overrides = {}) => ({
  portfolioAppId,
  portfolioApiBaseUrl: "https://portfolio.example.com",
  portfolioApiKey: `portfolio-delivery-key-${portfolioAppId}-32chars`,
  portfolioPlansApiKey: `portfolio-tier-reader-key-${portfolioAppId}-32chars`,
  estateApiKey: `estate-callback-key-${portfolioAppId}-32chars`,
  scopes: ["health:read"],
  ...overrides,
});

const withMocks = (t, entries, user) => {
  const originals = {
    integrationConfig: process.env.PORTFOLIO_APP_INTEGRATIONS_JSON,
    findById: Users.findById,
    axiosGet: axios.get,
    loggerError: logger.error,
  };
  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify(entries);
  Users.findById = () => ({
    select: async () => user,
  });
  logger.error = () => {};
  t.after(() => {
    if (originals.integrationConfig === undefined) {
      delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
    } else {
      process.env.PORTFOLIO_APP_INTEGRATIONS_JSON =
        originals.integrationConfig;
    }
    Users.findById = originals.findById;
    axios.get = originals.axiosGet;
    logger.error = originals.loggerError;
  });
};

const activePlan = (appId, overrides = {}) => ({
  id: new mongoose.Types.ObjectId().toString(),
  appId,
  name: "Pro",
  interval: "Monthly",
  price: 9.99,
  currency: "USD",
  status: "Active",
  limits: ["5 team seats"],
  ...overrides,
});

test("authenticated tier reads resolve the user's app and return only active tiers", async (t) => {
  const appId = "65aabbccddeeff0011223344";
  const otherAppId = "65aabbccddeeff0011223345";
  const plansKey = `portfolio-tier-reader-key-${appId}-32chars`;
  withMocks(t, [integrationEntry(appId)], { portfolioAppId: appId });
  let upstreamRequest;
  axios.get = async (endpoint, config) => {
    upstreamRequest = { endpoint, config };
    return {
      status: 200,
      data: {
        success: true,
        data: {
          plans: [
            activePlan(appId),
            activePlan(appId, { status: "Draft" }),
          ],
        },
      },
    };
  };

  const res = response();
  await getUserSubscriptionPlans({
    user: { userId: new mongoose.Types.ObjectId().toString() },
    body: { portfolioAppId: otherAppId },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(upstreamRequest.endpoint, "https://portfolio.example.com/api/integrations/plans");
  assert.equal(
    upstreamRequest.config.headers["X-API-Key"],
    `portfolio-delivery-key-${appId}-32chars`,
  );
  assert.equal(upstreamRequest.config.maxRedirects, 0);
  assert.deepEqual(res.body.plans.map((plan) => plan.status), ["Active"]);
  assert.equal(JSON.stringify(res.body).includes(plansKey), false);
});

test("unassigned users with multiple app integrations are rejected before upstream access", async (t) => {
  const firstAppId = "65aabbccddeeff0011223344";
  const secondAppId = "65aabbccddeeff0011223345";
  withMocks(
    t,
    [integrationEntry(firstAppId), integrationEntry(secondAppId)],
    { portfolioAppId: null, save: async () => {} },
  );
  axios.get = async () => {
    assert.fail("Unassigned users must not trigger an upstream request");
  };

  const res = response();
  await getUserSubscriptionPlans({
    user: { userId: new mongoose.Types.ObjectId().toString() },
  }, res);

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "APP_ASSOCIATION_REQUIRED");
});

test("tier reads use the same Portfolio key as other app integrations", async (t) => {
  const appId = "65aabbccddeeff0011223344";
  const otherAppId = "65aabbccddeeff0011223345";
  withMocks(
    t,
    [integrationEntry(appId)],
    { portfolioAppId: appId },
  );
  let upstreamRequest;
  let upstreamCallCount = 0;
  axios.get = async (endpoint, config) => {
    upstreamCallCount += 1;
    upstreamRequest = { endpoint, config };
    return {
      status: 200,
      data: { success: true, data: { plans: [activePlan(appId)] } },
    };
  };

  const fallbackResponse = response();
  await getUserSubscriptionPlans({
    user: { userId: new mongoose.Types.ObjectId().toString() },
  }, fallbackResponse);
  assert.equal(fallbackResponse.statusCode, 200);
  assert.equal(upstreamRequest.config.headers["X-API-Key"], `portfolio-delivery-key-${appId}-32chars`);

  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify([
    integrationEntry(otherAppId),
  ]);
  const unconfiguredAppResponse = response();
  await getUserSubscriptionPlans({
    user: { userId: new mongoose.Types.ObjectId().toString() },
  }, unconfiguredAppResponse);
  assert.equal(unconfiguredAppResponse.statusCode, 503);
  assert.equal(unconfiguredAppResponse.body.code, "PORTFOLIO_PLANS_INTEGRATION_NOT_CONFIGURED");
  assert.equal(upstreamCallCount, 1);

  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify([
    integrationEntry(appId),
  ]);
  axios.get = async () => ({
    status: 200,
    data: {
      success: true,
      data: { plans: [activePlan("65aabbccddeeff0011223345")] },
    },
  });
  const invalidResponse = response();
  await getUserSubscriptionPlans({
    user: { userId: new mongoose.Types.ObjectId().toString() },
  }, invalidResponse);
  assert.equal(invalidResponse.statusCode, 502);
  assert.equal(invalidResponse.body.success, false);
  assert.equal(invalidResponse.body.plans, undefined);
});

test("Portfolio request failures return a service error without exposing upstream details", async (t) => {
  const appId = "65aabbccddeeff0011223344";
  withMocks(t, [integrationEntry(appId)], { portfolioAppId: appId });
  axios.get = async () => {
    throw new Error("private upstream failure details");
  };

  const res = response();
  await getUserSubscriptionPlans({
    user: { userId: new mongoose.Types.ObjectId().toString() },
  }, res);

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.success, false);
  assert.equal(JSON.stringify(res.body).includes("private upstream failure details"), false);
});

test("missing authentication is rejected without loading a user", async (t) => {
  const originalFindById = Users.findById;
  let queried = false;
  Users.findById = () => {
    queried = true;
    throw new Error("User lookup should not occur");
  };
  t.after(() => {
    Users.findById = originalFindById;
  });

  const res = response();
  await getUserSubscriptionPlans({}, res);
  assert.equal(res.statusCode, 401);
  assert.equal(queried, false);
});
