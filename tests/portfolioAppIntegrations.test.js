const assert = require("node:assert/strict");
const { test } = require("node:test");
const createAppIntegrationAuthMiddleware = require("../middleware/appIntegrationAuthMiddleware");
const {
  authenticateEstateApiKey,
  findPortfolioAppIntegration,
  getPortfolioAppIntegrations,
} = require("../utils/portfolioAppIntegrations");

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

const setConfig = (t, value) => {
  const previous = process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify(value);
  t.after(() => {
    if (previous === undefined) delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
    else process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = previous;
  });
};

test("Portfolio app registry binds direction-specific keys and scopes to a single app", (t) => {
  const appId = "65aabbccddeeff0011223344";
  const estateApiKey = "estate-api-key-for-this-portfolio-app-32-bytes";
  setConfig(t, [{
    portfolioAppId: appId,
    portfolioAppSlug: "property-fit",
    portfolioApiBaseUrl: "https://portfolio.example.com",
    portfolioApiKey: "portfolio-api-key-for-this-estate-app-32-bytes",
    portfolioPlansApiKey: "portfolio-plans-api-key-for-this-app-32-bytes",
    estateApiKey,
    scopes: ["users:read", "support:callback"],
  }]);

  assert.equal(getPortfolioAppIntegrations().length, 1);
  assert.equal(authenticateEstateApiKey(estateApiKey).portfolioAppId, appId);
  assert.equal(findPortfolioAppIntegration(appId).portfolioApiBaseUrl, "https://portfolio.example.com");
  assert.equal(findPortfolioAppIntegration(appId).portfolioAppSlug, "property-fit");
  assert.equal(
    findPortfolioAppIntegration(appId).portfolioPlansApiKey,
    "portfolio-plans-api-key-for-this-app-32-bytes",
  );
  assert.equal(authenticateEstateApiKey("wrong-key"), null);
});

test("Portfolio app slugs must be normalized and unique when configured", (t) => {
  const appId = "65aabbccddeeff0011223344";
  const baseEntry = {
    portfolioApiBaseUrl: "https://portfolio.example.com",
    portfolioApiKey: "portfolio-key-for-legal-proxy-32-bytes",
    estateApiKey: "estate-key-for-legal-proxy-32-bytes",
    scopes: ["health:read"],
  };
  const previous = process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
  t.after(() => {
    if (previous === undefined) delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
    else process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = previous;
  });
  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify([{
    ...baseEntry,
    portfolioAppId: appId,
    portfolioAppSlug: "Property-Fit",
  }]);
  assert.throws(getPortfolioAppIntegrations, /invalid/i);

  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify([
    { ...baseEntry, portfolioAppId: appId, portfolioAppSlug: "property-fit" },
    {
      ...baseEntry,
      portfolioAppId: "65aabbccddeeff0011223345",
      portfolioAppSlug: "property-fit",
      portfolioApiKey: "portfolio-key-for-another-app-32-bytes",
      estateApiKey: "estate-key-for-another-app-32-bytes",
    },
  ]);
  assert.throws(getPortfolioAppIntegrations, /invalid/i);
});

test("Portfolio integration middleware enforces scope and binds identity from the key", (t) => {
  const appId = "65aabbccddeeff0011223344";
  const key = "per-app-estate-api-key-with-at-least-32-bytes";
  setConfig(t, [{
    portfolioAppId: appId,
    portfolioApiBaseUrl: "https://portfolio.example.com",
    portfolioApiKey: "per-app-portfolio-api-key-with-at-least-32-bytes",
    estateApiKey: key,
    scopes: ["communications:read"],
  }]);

  const req = {
    body: { appId: "65aabbccddeeff0011223345" },
    get: () => key,
  };
  const unauthorizedScope = response();
  createAppIntegrationAuthMiddleware("communications:write")(
    req,
    unauthorizedScope,
    () => assert.fail("A key without the required scope must not continue"),
  );
  assert.equal(unauthorizedScope.statusCode, 403);

  const authorized = response();
  let nextCalled = false;
  createAppIntegrationAuthMiddleware("communications:read")(
    req,
    authorized,
    () => { nextCalled = true; },
  );
  assert.equal(nextCalled, true);
  assert.equal(req.appIntegration.portfolioAppId, appId);
});

test("Portfolio app registry rejects duplicate app bindings and reused directional keys", (t) => {
  const appId = "65aabbccddeeff0011223344";
  const key = "this-secret-is-at-least-32-bytes-long";
  const previous = process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
  t.after(() => {
    if (previous === undefined) delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
    else process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = previous;
  });
  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify([
    {
      portfolioAppId: appId,
      portfolioApiBaseUrl: "https://portfolio.example.com",
      portfolioApiKey: key,
      estateApiKey: "another-secret-is-at-least-32-bytes",
      scopes: ["health:read"],
    },
    {
      portfolioAppId: appId,
      portfolioApiBaseUrl: "https://portfolio-two.example.com",
      portfolioApiKey: "unique-portfolio-secret-at-least-32",
      estateApiKey: "unique-estate-secret-at-least-32-bytes",
      scopes: ["health:read"],
    },
  ]);
  assert.throws(getPortfolioAppIntegrations, /invalid/i);

  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify([
    {
      portfolioAppId: appId,
      portfolioApiBaseUrl: "https://portfolio.example.com",
      portfolioApiKey: key,
      estateApiKey: "another-secret-is-at-least-32-bytes",
      scopes: ["health:read"],
    },
    {
      portfolioAppId: "65aabbccddeeff0011223345",
      portfolioApiBaseUrl: "https://portfolio-two.example.com",
      portfolioApiKey: key,
      estateApiKey: "unique-estate-secret-at-least-32-bytes",
      scopes: ["health:read"],
    },
  ]);
  assert.throws(getPortfolioAppIntegrations, /unique/i);
});

test("legacy plan key configuration may reuse the shared key but not the Estate key", (t) => {
  const appId = "65aabbccddeeff0011223344";
  const key = "per-app-integration-secret-at-least-32-bytes";
  setConfig(t, [{
    portfolioAppId: appId,
    portfolioApiBaseUrl: "https://portfolio.example.com",
    portfolioApiKey: key,
    portfolioPlansApiKey: key,
    estateApiKey: "different-estate-api-key-at-least-32-bytes",
    scopes: ["health:read"],
  }]);

  assert.equal(getPortfolioAppIntegrations()[0].portfolioPlansApiKey, key);

  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify([{
    portfolioAppId: appId,
    portfolioApiBaseUrl: "https://portfolio.example.com",
    portfolioApiKey: key,
    portfolioPlansApiKey: "different-plan-key-at-least-32-bytes",
    estateApiKey: "different-plan-key-at-least-32-bytes",
    scopes: ["health:read"],
  }]);
  assert.throws(getPortfolioAppIntegrations, /invalid/i);
});
