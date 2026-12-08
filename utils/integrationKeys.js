const { randomBytes } = require("node:crypto");

const INTEGRATION_KEY_BYTES = 32;

function createIntegrationKeys() {
  const integrationApiKey = randomBytes(INTEGRATION_KEY_BYTES).toString("base64url");
  let integrationBanApiKey = randomBytes(INTEGRATION_KEY_BYTES).toString("base64url");

  while (integrationBanApiKey === integrationApiKey) {
    integrationBanApiKey = randomBytes(INTEGRATION_KEY_BYTES).toString("base64url");
  }

  return { integrationApiKey, integrationBanApiKey };
}

module.exports = { createIntegrationKeys };
