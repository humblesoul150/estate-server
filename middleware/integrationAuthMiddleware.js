const { createHash, timingSafeEqual } = require("node:crypto");

const hash = (value) => createHash("sha256").update(value, "utf8").digest();

const createIntegrationApiKeyMiddleware = (
  environmentVariable,
  mustDifferFrom = [],
) => (
  req,
  res,
  next,
) => {
  const expectedApiKey = process.env[environmentVariable];
  if (
    !expectedApiKey ||
    Buffer.byteLength(expectedApiKey, "utf8") < 32 ||
    mustDifferFrom.some((otherVariable) =>
      process.env[otherVariable] === expectedApiKey,
    )
  ) {
    return res.status(503).json({ message: "Integration API is not configured" });
  }

  const providedApiKey = req.get("X-API-Key");
  if (
    typeof providedApiKey !== "string" ||
    !timingSafeEqual(hash(providedApiKey), hash(expectedApiKey))
  ) {
    return res.status(401).json({ message: "Invalid integration credentials" });
  }

  return next();
};

module.exports = createIntegrationApiKeyMiddleware("INTEGRATION_API_KEY");
module.exports.createIntegrationApiKeyMiddleware =
  createIntegrationApiKeyMiddleware;
