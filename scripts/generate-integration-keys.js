const { createIntegrationKeys } = require("../utils/integrationKeys");

const { integrationApiKey, integrationBanApiKey } = createIntegrationKeys();

process.stderr.write(
  "Generated secrets are printed once below. Copy them to your deployment secret manager; do not commit them.\n",
);
process.stdout.write([
  "# Estate server",
  `INTEGRATION_API_KEY=${integrationApiKey}`,
  `INTEGRATION_BAN_API_KEY=${integrationBanApiKey}`,
  "",
  "# Portfolio server (use the same ban key as above)",
  `APP_INTEGRATION_BAN_API_KEY=${integrationBanApiKey}`,
  "",
].join("\n"));
