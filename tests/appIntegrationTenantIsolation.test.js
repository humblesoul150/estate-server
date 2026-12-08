const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Users = require("../models/user");
const { assignPortfolioApp } = require("../controllers/userController");
const { listIntegrationUsers } = require("../controllers/integrationController");
const createAppIntegrationAuthMiddleware = require("../middleware/appIntegrationAuthMiddleware");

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

const setAppConfig = (t, appId, additionalAppIds = []) => {
  const previous = process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify(
    [appId, ...additionalAppIds].map((portfolioAppId, index) => ({
      portfolioAppId,
      portfolioApiBaseUrl: `https://portfolio-${index}.example.com`,
      portfolioApiKey: `portfolio-key-${index}-for-this-app-at-least-32-bytes`,
      estateApiKey: `estate-key-${index}-for-this-app-at-least-32-bytes-long`,
      scopes: ["users:read"],
    })),
  );
  t.after(() => {
    if (previous === undefined) delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
    else process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = previous;
  });
};

test("user export query is constrained to the credential-bound app", async (t) => {
  const appId = "65aabbccddeeff0011223344";
  setAppConfig(t, appId);
  const originalFind = Users.find;
  const originalUpdateMany = Users.updateMany;
  let actualFilter;
  let actualAssignment;
  Users.updateMany = async (filter, update) => {
    actualAssignment = { filter, update };
    return { modifiedCount: 0 };
  };
  Users.find = (filter) => {
    actualFilter = filter;
    return {
      select() { return this; },
      sort() { return this; },
      limit() { return this; },
      lean: async () => [],
    };
  };
  t.after(() => {
    Users.find = originalFind;
    Users.updateMany = originalUpdateMany;
  });

  const res = response();
  await listIntegrationUsers({
    query: {},
    appIntegration: { portfolioAppId: appId, legacy: false },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(actualFilter, { portfolioAppId: appId });
  assert.deepEqual(actualAssignment, {
    filter: { portfolioAppId: null },
    update: { $set: { portfolioAppId: appId } },
  });
});

test("user export does not assign unlinked users when multiple apps are configured", async (t) => {
  const appId = "65aabbccddeeff0011223344";
  setAppConfig(t, appId, ["65aabbccddeeff0011223345"]);
  const originalFind = Users.find;
  const originalUpdateMany = Users.updateMany;
  let assignmentAttempted = false;
  Users.updateMany = async () => {
    assignmentAttempted = true;
    return { modifiedCount: 0 };
  };
  Users.find = (filter) => ({
    select() { return this; },
    sort() { return this; },
    limit() { return this; },
    lean: async () => [],
  });
  t.after(() => {
    Users.find = originalFind;
    Users.updateMany = originalUpdateMany;
  });

  const res = response();
  await listIntegrationUsers({
    query: {},
    appIntegration: { portfolioAppId: appId, legacy: false },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(assignmentAttempted, false);
});

test("admin app assignment only accepts a configured Portfolio app", async (t) => {
  const appId = "65aabbccddeeff0011223344";
  setAppConfig(t, appId);
  const originals = {
    findById: Users.findById,
    findByIdAndUpdate: Users.findByIdAndUpdate,
  };
  const userId = new mongoose.Types.ObjectId();
  let update;
  Users.findById = () => ({
    select() {
      return { lean: async () => ({ role: "admin" }) };
    },
  });
  Users.findByIdAndUpdate = (id, changes) => {
    update = { id, changes };
    return {
      select: async () => ({ _id: id, portfolioAppId: changes.$set.portfolioAppId }),
    };
  };
  t.after(() => {
    Users.findById = originals.findById;
    Users.findByIdAndUpdate = originals.findByIdAndUpdate;
  });

  const res = response();
  await assignPortfolioApp({
    params: { userId: String(userId) },
    body: { appId },
    user: { userId: String(new mongoose.Types.ObjectId()) },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.portfolioAppId, appId);
  assert.deepEqual(update, {
    id: String(userId),
    changes: { $set: { portfolioAppId: appId } },
  });
});

test("legacy authentication is disabled unless migration mode is explicit", () => {
  const previous = {
    appConfig: process.env.PORTFOLIO_APP_INTEGRATIONS_JSON,
    legacy: process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS,
  };
  delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
  delete process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS;
  try {
    let legacyCalled = false;
    const res = response();
    createAppIntegrationAuthMiddleware("users:read", (_req, _res, next) => {
      legacyCalled = true;
      next();
    })({ get: () => "legacy-key" }, res, () => {
      assert.fail("Legacy authentication must not be used by default");
    });

    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, "APP_INTEGRATION_NOT_CONFIGURED");
    assert.equal(legacyCalled, false);
  } finally {
    if (previous.appConfig === undefined) delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
    else process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = previous.appConfig;
    if (previous.legacy === undefined) delete process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS;
    else process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = previous.legacy;
  }
});
