const {
  createIntegrationApiKeyMiddleware,
} = require("./integrationAuthMiddleware");

module.exports = createIntegrationApiKeyMiddleware(
  "INTEGRATION_BAN_API_KEY",
  ["INTEGRATION_API_KEY"],
);
