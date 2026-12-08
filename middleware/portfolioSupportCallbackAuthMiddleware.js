const {
  createIntegrationApiKeyMiddleware,
} = require("./integrationAuthMiddleware");

module.exports = createIntegrationApiKeyMiddleware(
  "PORTFOLIO_SUPPORT_CALLBACK_API_KEY",
  [
    "INTEGRATION_API_KEY",
    "INTEGRATION_BAN_API_KEY",
    "EXTERNAL_SUPPORT_API_KEY",
  ],
);
