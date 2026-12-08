const { createHash, timingSafeEqual } = require("node:crypto");

const SCOPES = new Set([
  "health:read",
  "users:read",
  "users:ban",
  "communications:read",
  "communications:write",
  "support:callback",
]);

const digest = (value) => createHash("sha256").update(value, "utf8").digest();

const failConfig = (message) => {
  const error = new Error(message);
  error.code = "PORTFOLIO_APP_INTEGRATIONS_INVALID";
  return error;
};

const getPortfolioAppIntegrations = () => {
  const raw = process.env.PORTFOLIO_APP_INTEGRATIONS_JSON;
  if (!raw) return [];

  let entries;
  try {
    entries = JSON.parse(raw);
  } catch {
    throw failConfig("PORTFOLIO_APP_INTEGRATIONS_JSON must be valid JSON.");
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw failConfig("PORTFOLIO_APP_INTEGRATIONS_JSON must be a non-empty array.");
  }

  const seenAppIds = new Set();
  const seenKeys = new Set();
  return entries.map((entry) => {
    const allowedFields = [
      "portfolioAppId",
      "portfolioApiBaseUrl",
      "portfolioApiKey",
      "estateApiKey",
      "scopes",
    ];
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.keys(entry).some((field) => !allowedFields.includes(field)) ||
      typeof entry.portfolioAppId !== "string" ||
      !/^[a-f\d]{24}$/i.test(entry.portfolioAppId) ||
      seenAppIds.has(entry.portfolioAppId.toLowerCase()) ||
      typeof entry.portfolioApiBaseUrl !== "string" ||
      typeof entry.portfolioApiKey !== "string" ||
      Buffer.byteLength(entry.portfolioApiKey, "utf8") < 32 ||
      typeof entry.estateApiKey !== "string" ||
      Buffer.byteLength(entry.estateApiKey, "utf8") < 32 ||
      entry.portfolioApiKey === entry.estateApiKey ||
      !Array.isArray(entry.scopes) ||
      entry.scopes.length === 0 ||
      entry.scopes.some((scope) => !SCOPES.has(scope)) ||
      new Set(entry.scopes).size !== entry.scopes.length
    ) {
      throw failConfig("A Portfolio app integration entry is invalid.");
    }

    let baseUrl;
    try {
      baseUrl = new URL(entry.portfolioApiBaseUrl);
    } catch {
      throw failConfig("A Portfolio API base URL is invalid.");
    }
    if (
      !["https:", ...(process.env.NODE_ENV === "production" ? [] : ["http:"])].includes(baseUrl.protocol) ||
      baseUrl.username ||
      baseUrl.password ||
      baseUrl.search ||
      baseUrl.hash
    ) {
      throw failConfig("A Portfolio API base URL must be an absolute HTTPS URL without credentials, query, or fragment.");
    }
    baseUrl.pathname = baseUrl.pathname.replace(/\/+$/, "");

    const keyFingerprints = [
      digest(entry.portfolioApiKey).toString("hex"),
      digest(entry.estateApiKey).toString("hex"),
    ];
    if (
      keyFingerprints.some((fingerprint) => seenKeys.has(fingerprint))
    ) {
      throw failConfig("Integration keys must be unique per app and direction.");
    }
    seenAppIds.add(entry.portfolioAppId.toLowerCase());
    keyFingerprints.forEach((fingerprint) => seenKeys.add(fingerprint));

    return {
      portfolioAppId: entry.portfolioAppId,
      portfolioApiBaseUrl: baseUrl.toString().replace(/\/+$/, ""),
      portfolioApiKey: entry.portfolioApiKey,
      estateApiKey: entry.estateApiKey,
      scopes: [...entry.scopes],
    };
  });
};

const findPortfolioAppIntegration = (portfolioAppId) =>
  getPortfolioAppIntegrations().find(
    (entry) => entry.portfolioAppId.toLowerCase() === String(portfolioAppId || "").toLowerCase(),
  ) || null;

const authenticateEstateApiKey = (providedKey) => {
  if (typeof providedKey !== "string") return null;
  const providedDigest = digest(providedKey);
  return getPortfolioAppIntegrations().find((entry) =>
    timingSafeEqual(providedDigest, digest(entry.estateApiKey)),
  ) || null;
};

module.exports = {
  SCOPES,
  authenticateEstateApiKey,
  findPortfolioAppIntegration,
  getPortfolioAppIntegrations,
};
