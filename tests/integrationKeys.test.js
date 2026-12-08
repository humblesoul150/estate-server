const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createIntegrationKeys } = require("../utils/integrationKeys");

test("integration key generator returns two distinct 32-byte URL-safe keys", () => {
  const { integrationApiKey, integrationBanApiKey } = createIntegrationKeys();

  assert.match(integrationApiKey, /^[A-Za-z0-9_-]{43}$/);
  assert.match(integrationBanApiKey, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(integrationApiKey, integrationBanApiKey);
});
