const cors = require("cors");

const parseAllowedOrigins = (configuredOrigins = "") => {
  const entries = configuredOrigins
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  return [...new Set(entries.map((entry) => {
    let parsed;
    try {
      parsed = new URL(entry);
    } catch (error) {
      throw new Error(`Invalid integration CORS origin: ${entry}`);
    }

    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.origin !== entry
    ) {
      throw new Error(`Invalid integration CORS origin: ${entry}`);
    }

    return parsed.origin;
  }))];
};

const createIntegrationCorsMiddleware = (allowedOrigins) => {
  const allowlist = new Set(allowedOrigins);

  return cors({
    origin(origin, callback) {
      if (!origin) {
        return callback(null, false);
      }

      return callback(null, allowlist.has(origin));
    },
    methods: ["GET", "OPTIONS"],
    allowedHeaders: ["Content-Type", "X-API-Key"],
    maxAge: 600,
    optionsSuccessStatus: 204,
  });
};

const allowedOrigins = parseAllowedOrigins(
  process.env.INTEGRATION_CORS_ALLOWED_ORIGINS,
);

module.exports = {
  middleware: createIntegrationCorsMiddleware(allowedOrigins),
  createIntegrationCorsMiddleware,
  parseAllowedOrigins,
};
