const { createSupportIntegrationKeys } = require("../utils/supportIntegrationKeys");

const { estateToPortfolio, portfolioToEstate } = createSupportIntegrationKeys();

process.stderr.write(
  "Generated secrets are printed once below. Copy them to deployment secret managers; do not commit them.\n",
);
process.stdout.write([
  "# Estate server",
  `EXTERNAL_SUPPORT_API_KEY=${estateToPortfolio}`,
  `PORTFOLIO_SUPPORT_CALLBACK_API_KEY=${portfolioToEstate}`,
  "",
  "# Portfolio server (use the matching Estate key for each direction)",
  `SUPPORT_CASE_INGESTION_API_KEY=${estateToPortfolio}`,
  `ESTATE_SUPPORT_CALLBACK_API_KEY=${portfolioToEstate}`,
  "",
].join("\n"));
