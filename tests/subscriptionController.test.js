const assert = require("node:assert/strict");
const { test } = require("node:test");
const axios = require("axios");
const mongoose = require("mongoose");
const Users = require("../models/user");
const controller = require("../controllers/subscriptionController");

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

test("authenticated subscription creation derives user/app and reuses the app Portfolio key", async (t) => {
  const appId = "65aabbccddeeff0011223344";
  const userId = new mongoose.Types.ObjectId().toString();
  const planId = new mongoose.Types.ObjectId().toString();
  const subscriptionId = new mongoose.Types.ObjectId().toString();
  const portfolioApiKey = "estate-portfolio-existing-key-with-at-least-32";
  const portfolioPlansApiKey = "separate-plan-reader-key-with-at-least-32";
  const previousConfig = process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
  const originalFindById = Users.findById;
  const originalAxiosRequest = axios.request;
  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify([{
    portfolioAppId: appId,
    portfolioApiBaseUrl: "https://portfolio.example.com",
    portfolioApiKey,
    portfolioPlansApiKey,
    estateApiKey: "estate-callback-key-with-at-least-32-bytes",
    scopes: ["health:read"],
  }]);
  Users.findById = () => ({
    select: async () => ({ _id: userId, portfolioAppId: appId }),
  });

  let upstreamRequest;
  axios.request = async (config) => {
    upstreamRequest = config;
    const now = new Date().toISOString();
    return {
      status: 201,
      data: {
        success: true,
        data: {
          subscription: {
            id: subscriptionId,
            status: "Active",
            paymentStatus: "not_integrated",
            planId,
            plan: {
              planId,
              name: "Pro",
              interval: "Monthly",
              tierRank: 1,
              price: 10,
              currency: "USD",
              limits: ["5 team seats"],
            },
            requestedAt: now,
            startedAt: now,
            currentPeriodStart: now,
            currentPeriodEnd: now,
            endedAt: null,
            pendingPlanChange: null,
            changeHistory: [],
            createdAt: now,
          },
        },
      },
    };
  };
  t.after(() => {
    if (previousConfig === undefined) delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
    else process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = previousConfig;
    Users.findById = originalFindById;
    axios.request = originalAxiosRequest;
  });

  const req = {
    user: { userId },
    body: { planId },
    params: {},
    query: {},
    get(name) {
      return name === "Idempotency-Key" ? "estate-request-key-123" : undefined;
    },
  };
  const res = response();
  await controller.createUserSubscription(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.body.subscription.id, subscriptionId);
  assert.equal(
    upstreamRequest.url,
    "https://portfolio.example.com/api/integrations/subscriptions",
  );
  assert.equal(upstreamRequest.headers["X-API-Key"], portfolioApiKey);
  assert.equal(upstreamRequest.headers["Idempotency-Key"], "estate-request-key-123");
  assert.deepEqual(upstreamRequest.data, { externalUserId: userId, planId });
  assert.equal(JSON.stringify(res.body).includes(portfolioApiKey), false);
});

test("subscription creation rejects client-supplied identity fields", async (t) => {
  const originalFindById = Users.findById;
  const originalAxiosRequest = axios.request;
  Users.findById = () => {
    assert.fail("Invalid body fields must be rejected before user lookup");
  };
  axios.request = async () => {
    assert.fail("Invalid body fields must not reach Portfolio");
  };
  t.after(() => {
    Users.findById = originalFindById;
    axios.request = originalAxiosRequest;
  });

  const req = {
    user: { userId: new mongoose.Types.ObjectId().toString() },
    body: {
      planId: new mongoose.Types.ObjectId().toString(),
      externalUserId: "another-user",
      appId: "65aabbccddeeff0011223344",
    },
    params: {},
    query: {},
    get: () => "estate-request-key-123",
  };
  const res = response();
  await controller.createUserSubscription(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "INVALID_REQUEST");
});
