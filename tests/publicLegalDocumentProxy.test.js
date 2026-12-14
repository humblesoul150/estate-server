const assert = require("node:assert/strict");
const { test } = require("node:test");
const axios = require("axios");
const logger = require("../configs/logger");
const {
  getPublishedLegalDocument,
  listPublishedLegalDocuments,
} = require("../controllers/publicLegalDocumentProxyController");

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

const integration = (overrides = {}) => ({
  portfolioAppId: "65aabbccddeeff0011223344",
  portfolioAppSlug: "property-fit",
  portfolioApiBaseUrl: "https://portfolio.example.com",
  portfolioApiKey: "portfolio-key-for-legal-proxy-32-bytes",
  estateApiKey: "estate-key-for-legal-proxy-32-bytes",
  scopes: ["health:read"],
  ...overrides,
});

const withSetup = (t, entries) => {
  const originals = {
    integrationConfig: process.env.PORTFOLIO_APP_INTEGRATIONS_JSON,
    axiosGet: axios.get,
    loggerError: logger.error,
  };
  process.env.PORTFOLIO_APP_INTEGRATIONS_JSON = JSON.stringify(entries);
  logger.error = () => {};
  t.after(() => {
    if (originals.integrationConfig === undefined) {
      delete process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
    } else {
      process.env.PORTFOLIO_APP_INTEGRATIONS_JSON =
        originals.integrationConfig;
    }
    axios.get = originals.axiosGet;
    logger.error = originals.loggerError;
  });
};

const publishedDocument = (type = "terms", overrides = {}) => ({
  type,
  title: "Terms of Service",
  versionNumber: 3,
  effectiveAt: "2026-12-01T00:00:00.000Z",
  publishedAt: "2026-11-30T00:00:00.000Z",
  sections: [{
    title: "Using the app",
    description: "",
    content: "Published policy text.",
    sortOrder: 0,
    revision: 99,
  }],
  state: "Published",
  revision: 8,
  _id: "internal-document-id",
  ...overrides,
});

const portfolioResponse = (slug, data, overrides = {}) => ({
  status: 200,
  data: {
    success: true,
    message: "Portfolio published legal document response.",
    data: {
      app: { name: "Property Fit", slug },
      ...data,
    },
    timestamp: "2026-12-11T00:00:00.000Z",
  },
  ...overrides,
});

test("legal list proxy uses only the configured Portfolio host and strips internal fields", async (t) => {
  withSetup(t, [integration()]);
  let request;
  axios.get = async (url, options) => {
    request = { url, options };
    return portfolioResponse("property-fit", {
      documents: [publishedDocument()],
    });
  };

  const res = response();
  await listPublishedLegalDocuments({ params: { slug: "property-fit" } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(
    request.url,
    "https://portfolio.example.com/api/public/apps/property-fit/legal-documents",
  );
  assert.equal(request.options.maxRedirects, 0);
  assert.equal(request.options.timeout, 10_000);
  assert.equal(request.options.headers["X-API-Key"], undefined);
  assert.deepEqual(res.body.data.app, {
    name: "Property Fit",
    slug: "property-fit",
  });
  assert.equal(res.body.data.documents[0].sections[0].content, "Published policy text.");
  assert.equal("state" in res.body.data.documents[0], false);
  assert.equal("revision" in res.body.data.documents[0], false);
  assert.equal("_id" in res.body.data.documents[0], false);
});

test("legal detail proxy forwards only supported document types", async (t) => {
  withSetup(t, [integration()]);
  let requestUrl = "";
  axios.get = async (url) => {
    requestUrl = url;
    return portfolioResponse("property-fit", {
      document: publishedDocument("privacy"),
    });
  };

  const res = response();
  await getPublishedLegalDocument({
    params: { slug: "property-fit", type: "privacy" },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(
    requestUrl,
    "https://portfolio.example.com/api/public/apps/property-fit/legal-documents/privacy",
  );
  assert.equal(res.body.data.document.type, "privacy");

  const invalidType = response();
  await getPublishedLegalDocument({
    params: { slug: "property-fit", type: "drafts" },
  }, invalidType);
  assert.equal(invalidType.statusCode, 404);
});

test("unknown app slugs and absent app slug mappings are not forwarded", async (t) => {
  withSetup(t, [
    integration(),
    integration({
      portfolioAppId: "65aabbccddeeff0011223345",
      portfolioAppSlug: undefined,
      portfolioApiBaseUrl: "https://other.example.com",
      portfolioApiKey: "another-portfolio-key-for-legal-proxy",
      estateApiKey: "another-estate-key-for-legal-proxy",
    }),
  ]);
  axios.get = async () => {
    assert.fail("Unconfigured slugs must never be forwarded");
  };

  const res = response();
  await listPublishedLegalDocuments({ params: { slug: "unknown-app" } }, res);
  assert.equal(res.statusCode, 404);

  const invalid = response();
  await listPublishedLegalDocuments({ params: { slug: "Property-Fit" } }, invalid);
  assert.equal(invalid.statusCode, 404);
});

test("Portfolio not-found, malformed tenant data, and network failures remain explicit", async (t) => {
  withSetup(t, [integration()]);

  axios.get = async () => ({ status: 404 });
  const notFound = response();
  await getPublishedLegalDocument({
    params: { slug: "property-fit", type: "terms" },
  }, notFound);
  assert.equal(notFound.statusCode, 404);

  axios.get = async () =>
    portfolioResponse("another-app", { documents: [] });
  const invalidTenant = response();
  await listPublishedLegalDocuments({
    params: { slug: "property-fit" },
  }, invalidTenant);
  assert.equal(invalidTenant.statusCode, 502);
  assert.equal(invalidTenant.body.success, false);

  axios.get = async () => {
    throw new Error("private upstream error");
  };
  const unavailable = response();
  await listPublishedLegalDocuments({
    params: { slug: "property-fit" },
  }, unavailable);
  assert.equal(unavailable.statusCode, 503);
  assert.equal(JSON.stringify(unavailable.body).includes("private upstream error"), false);
});
