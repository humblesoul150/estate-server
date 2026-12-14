const { createHash, timingSafeEqual } = require("node:crypto");

const SCOPES = new Set([
  "health:read",
  "users:read",
  "users:ban",
  "communications:read",
  "communications:write",
  "support:callback",
]);
const PORTFOLIO_APP_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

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
  const seenAppSlugs = new Set();
  const seenKeys = new Set();
  return entries.map((entry) => {
    const allowedFields = [
      "portfolioAppId",
      "portfolioAppSlug",
      "portfolioApiBaseUrl",
      "portfolioApiKey",
      "portfolioPlansApiKey",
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
      (entry.portfolioAppSlug !== undefined &&
        (typeof entry.portfolioAppSlug !== "string" ||
          !PORTFOLIO_APP_SLUG_PATTERN.test(entry.portfolioAppSlug) ||
          seenAppSlugs.has(entry.portfolioAppSlug))) ||
      typeof entry.portfolioApiBaseUrl !== "string" ||
      typeof entry.portfolioApiKey !== "string" ||
      Buffer.byteLength(entry.portfolioApiKey, "utf8") < 32 ||
      (entry.portfolioPlansApiKey !== undefined &&
        (typeof entry.portfolioPlansApiKey !== "string" ||
          Buffer.byteLength(entry.portfolioPlansApiKey, "utf8") < 32)) ||
      typeof entry.estateApiKey !== "string" ||
      Buffer.byteLength(entry.estateApiKey, "utf8") < 32 ||
      entry.portfolioApiKey === entry.estateApiKey ||
      (entry.portfolioPlansApiKey !== undefined &&
        entry.portfolioPlansApiKey === entry.estateApiKey) ||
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

    const portfolioApiFingerprint = digest(entry.portfolioApiKey).toString("hex");
    const planApiFingerprint = entry.portfolioPlansApiKey
      ? digest(entry.portfolioPlansApiKey).toString("hex")
      : null;
    const keyFingerprints = [
      portfolioApiFingerprint,
      ...(planApiFingerprint && planApiFingerprint !== portfolioApiFingerprint
        ? [planApiFingerprint]
        : []),
      digest(entry.estateApiKey).toString("hex"),
    ];
    if (
      keyFingerprints.some((fingerprint) => seenKeys.has(fingerprint))
    ) {
      throw failConfig("Integration keys must be unique per app and direction.");
    }
    seenAppIds.add(entry.portfolioAppId.toLowerCase());
    if (entry.portfolioAppSlug !== undefined) {
      seenAppSlugs.add(entry.portfolioAppSlug);
    }
    keyFingerprints.forEach((fingerprint) => seenKeys.add(fingerprint));

    return {
      portfolioAppId: entry.portfolioAppId,
      portfolioAppSlug: entry.portfolioAppSlug || null,
      portfolioApiBaseUrl: baseUrl.toString().replace(/\/+$/, ""),
      portfolioApiKey: entry.portfolioApiKey,
      portfolioPlansApiKey: entry.portfolioPlansApiKey || null,
      estateApiKey: entry.estateApiKey,
      scopes: [...entry.scopes],
    };
  });
};

const findPortfolioAppIntegration = (portfolioAppId) =>
  getPortfolioAppIntegrations().find(
    (entry) => entry.portfolioAppId.toLowerCase() === String(portfolioAppId || "").toLowerCase(),
  ) || null;

const findPortfolioAppIntegrationBySlug = (portfolioAppSlug) =>
  getPortfolioAppIntegrations().find(
    (entry) => entry.portfolioAppSlug === portfolioAppSlug,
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
  findPortfolioAppIntegrationBySlug,
  getPortfolioAppIntegrations,
};
