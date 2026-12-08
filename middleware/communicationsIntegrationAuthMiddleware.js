const {
  createIntegrationApiKeyMiddleware,
} = require("./integrationAuthMiddleware");

module.exports = createIntegrationApiKeyMiddleware(
  "PORTFOLIO_COMMUNICATIONS_API_KEY",
  ["INTEGRATION_API_KEY", "INTEGRATION_BAN_API_KEY"],
);
