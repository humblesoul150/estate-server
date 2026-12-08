const assert = require("node:assert/strict");
const http = require("node:http");
const { test } = require("node:test");
const express = require("express");
const mongoose = require("mongoose");
const integrationAuthMiddleware = require("../middleware/integrationAuthMiddleware");
const {
  createIntegrationCorsMiddleware,
  parseAllowedOrigins,
} = require("../middleware/integrationCorsMiddleware");
const { listIntegrationUsers } = require("../controllers/integrationController");
const Users = require("../models/user");

const response = () => ({
  statusCode: 200,
  body: undefined,
  headers: {},
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
  set(name, value) {
    this.headers[name] = value;
    return this;
  },
});

test("integration API key rejects missing, incorrect, and unconfigured credentials", () => {
  const originalApiKey = process.env.INTEGRATION_API_KEY;
  const invoke = (apiKey) => {
    let nextCalled = false;
    const req = { get: () => apiKey };
    const res = response();
    integrationAuthMiddleware(req, res, () => {
      nextCalled = true;
    });
    return { res, nextCalled };
  };

  try {
    const validApiKey = "test-integration-secret-with-32-bytes-minimum";
    process.env.INTEGRATION_API_KEY = validApiKey;
    assert.equal(invoke(validApiKey).nextCalled, true);
    assert.equal(invoke(undefined).res.statusCode, 401);
    assert.equal(
      invoke("incorrect-integration-secret-long").res.statusCode,
      401,
    );

    process.env.INTEGRATION_API_KEY = "too-short";
    assert.equal(invoke("too-short").res.statusCode, 503);

    delete process.env.INTEGRATION_API_KEY;
    assert.equal(invoke("test-integration-secret").res.statusCode, 503);
  } finally {
    if (originalApiKey === undefined) {
      delete process.env.INTEGRATION_API_KEY;
    } else {
      process.env.INTEGRATION_API_KEY = originalApiKey;
    }
  }
});

test("integration route requires the API key and disables response caching", async () => {
  const originalApiKey = process.env.INTEGRATION_API_KEY;
  const originalLegacySetting = process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS;
  const originalFind = Users.find;
  process.env.INTEGRATION_API_KEY =
    "route-integration-secret-with-at-least-32-bytes";
  process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = "true";
  Users.find = () => ({
    select() {
      return this;
    },
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    lean: async () => [],
  });

  const app = express();
  app.use("/v1", require("../routes/integrationRoutes"));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const url = `http://127.0.0.1:${port}/v1/users`;
    const unauthorizedResponse = await fetch(url);
    assert.equal(unauthorizedResponse.status, 401);
    assert.equal(unauthorizedResponse.headers.get("cache-control"), "no-store");

    const authorizedResponse = await fetch(url, {
      headers: { "X-API-Key": process.env.INTEGRATION_API_KEY },
    });
    assert.equal(authorizedResponse.status, 200);
    assert.equal(authorizedResponse.headers.get("cache-control"), "no-store");
    assert.deepEqual(await authorizedResponse.json(), {
      users: [],
      pagination: { limit: 50, hasMore: false, nextCursor: null },
      capabilities: { activeSubscriptions: false },
    });
  } finally {
    Users.find = originalFind;
    if (originalApiKey === undefined) {
      delete process.env.INTEGRATION_API_KEY;
    } else {
      process.env.INTEGRATION_API_KEY = originalApiKey;
    }
    if (originalLegacySetting === undefined) {
      delete process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS;
    } else {
      process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = originalLegacySetting;
    }
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("integration user export returns allowlisted fields and a bounded cursor page", async () => {
  const originalFind = Users.find;
  const ids = [
    new mongoose.Types.ObjectId(),
    new mongoose.Types.ObjectId(),
    new mongoose.Types.ObjectId(),
  ];
  const sourceUsers = ids.map((id) => ({
    _id: id,
    firstName: "Ada",
    lastName: "Lovelace",
    avatar: { url: "https://cdn.example/avatar.png", publicId: "private-id" },
    role: "user",
    email: "ada@example.com",
    phoneNumber: "+10000000000",
    publicContact: { showEmail: false, showPhone: true },
    gender: "female",
    bio: "Profile bio",
    subscription: [new mongoose.Types.ObjectId()],
    coordinates: { long: 1.25, lat: 2.5 },
    isLoggedIn: true,
    isOnline: false,
    lastSeen: new Date("2026-01-01T00:00:00.000Z"),
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    isVerified: true,
    isBanned: { status: true, reason: "Policy violation" },
    password: "must-not-leak",
    verificationToken: "must-not-leak",
    nin: "must-not-leak",
  }));
  let actualFilter;
  let selectedFields;
  let actualSort;
  let actualLimit;
  Users.find = (filter) => {
    actualFilter = filter;
    return {
      select(fields) {
        selectedFields = fields;
        return this;
      },
      sort(sort) {
        actualSort = sort;
        return this;
      },
      limit(limit) {
        actualLimit = limit;
        return this;
      },
      lean: async () => sourceUsers,
    };
  };

  try {
    const res = response();
    await listIntegrationUsers({ query: { limit: "2" } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(actualLimit, 3);
    assert.deepEqual(actualFilter, {});
    assert.deepEqual(actualSort, { _id: 1 });
    assert.match(selectedFields, /isBanned\.reason/);
    assert.doesNotMatch(selectedFields, /password|verificationToken|nin/);
    assert.equal(res.body.users.length, 2);
    assert.equal(res.body.users[0].id, ids[0].toString());
    assert.deepEqual(res.body.users[0].avatar, {
      url: "https://cdn.example/avatar.png",
    });
    assert.equal(res.body.users[0].email, "ada@example.com");
    assert.equal(res.body.users[0].phoneNumber, "+10000000000");
    assert.equal(res.body.users[0].publicContact.showEmail, false);
    assert.equal(res.body.users[0].gender, "female");
    assert.equal(res.body.users[0].bio, "Profile bio");
    assert.deepEqual(res.body.users[0].coordinates, { long: 1.25, lat: 2.5 });
    assert.equal(res.body.users[0].isVerified, true);
    assert.equal(res.body.users[0].isBanned.reason, "Policy violation");
    assert.equal(typeof res.body.users[0].subscription[0], "string");
    assert.equal("password" in res.body.users[0], false);
    assert.equal("verificationToken" in res.body.users[0], false);
    assert.equal("nin" in res.body.users[0], false);
    assert.equal(res.body.pagination.hasMore, true);
    assert.equal(res.body.pagination.nextCursor, ids[1].toString());
    assert.deepEqual(res.body.capabilities, { activeSubscriptions: false });

    const cursorRes = response();
    await listIntegrationUsers(
      { query: { cursor: ids[0].toString(), limit: "1" } },
      cursorRes,
    );
    assert.deepEqual(actualFilter, { _id: { $gt: ids[0] } });

    const filteredRes = response();
    await listIntegrationUsers(
      { query: { search: "ada", verification: "verified" } },
      filteredRes,
    );
    assert.deepEqual(actualFilter, {
      isVerified: true,
      $or: [
        { firstName: { $regex: "ada", $options: "i" } },
        { lastName: { $regex: "ada", $options: "i" } },
        { email: { $regex: "ada", $options: "i" } },
        { phoneNumber: { $regex: "ada", $options: "i" } },
      ],
    });

    const invalidCursorRes = response();
    await listIntegrationUsers(
      { query: { cursor: "not-an-object-id" } },
      invalidCursorRes,
    );
    assert.equal(invalidCursorRes.statusCode, 400);

    const invalidLimitRes = response();
    await listIntegrationUsers({ query: { limit: "101" } }, invalidLimitRes);
    assert.equal(invalidLimitRes.statusCode, 400);

    const invalidSearchRes = response();
    await listIntegrationUsers({ query: { search: "a".repeat(101) } }, invalidSearchRes);
    assert.equal(invalidSearchRes.statusCode, 400);
  } finally {
    Users.find = originalFind;
  }
});

test("integration CORS validates origins and handles preflight allowlisting", async () => {
  assert.deepEqual(
    parseAllowedOrigins("https://app.example.com, https://admin.example.com"),
    ["https://app.example.com", "https://admin.example.com"],
  );
  assert.throws(() =>
    parseAllowedOrigins("https://app.example.com/untrusted-path"),
  );

  const app = express();
  app.use(createIntegrationCorsMiddleware(["https://app.example.com"]));
  app.get("/users", (req, res) => res.status(200).json({ users: [] }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const allowedResponse = await fetch(`http://127.0.0.1:${port}/users`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.example.com",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-api-key",
      },
    });
    assert.equal(allowedResponse.status, 204);
    assert.equal(
      allowedResponse.headers.get("access-control-allow-origin"),
      "https://app.example.com",
    );
    assert.match(
      allowedResponse.headers.get("access-control-allow-headers"),
      /X-API-Key/i,
    );
    assert.equal(
      allowedResponse.headers.get("access-control-allow-credentials"),
      null,
    );

    const rejectedResponse = await fetch(`http://127.0.0.1:${port}/users`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://untrusted.example",
        "Access-Control-Request-Method": "GET",
      },
    });
    assert.equal(
      rejectedResponse.headers.get("access-control-allow-origin"),
      null,
    );
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
