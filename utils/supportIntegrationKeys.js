const { randomBytes } = require("node:crypto");

const SUPPORT_INTEGRATION_KEY_BYTES = 32;

const createSupportIntegrationKeys = () => {
  const estateToPortfolio = randomBytes(SUPPORT_INTEGRATION_KEY_BYTES).toString("base64url");
  let portfolioToEstate = randomBytes(SUPPORT_INTEGRATION_KEY_BYTES).toString("base64url");
  while (portfolioToEstate === estateToPortfolio) {
    portfolioToEstate = randomBytes(SUPPORT_INTEGRATION_KEY_BYTES).toString("base64url");
  }
  return { estateToPortfolio, portfolioToEstate };
};

module.exports = { createSupportIntegrationKeys };
