const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createSupportIntegrationKeys } = require("../utils/supportIntegrationKeys");

test("support integration keys are distinct, strong, and environment safe", () => {
  const keys = createSupportIntegrationKeys();
  assert.notEqual(keys.estateToPortfolio, keys.portfolioToEstate);
  assert.ok(Buffer.byteLength(keys.estateToPortfolio, "utf8") >= 32);
  assert.ok(Buffer.byteLength(keys.portfolioToEstate, "utf8") >= 32);
  assert.match(keys.estateToPortfolio, /^[A-Za-z0-9_-]+$/);
  assert.match(keys.portfolioToEstate, /^[A-Za-z0-9_-]+$/);
});
