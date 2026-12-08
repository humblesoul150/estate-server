const assert = require("node:assert/strict");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const Users = require("../models/user");
const { loginUser } = require("../controllers/authController");
const authMiddleware = require("../middleware/authMiddleware");
const socketAuthMiddleware = require("../middleware/socketAuthMiddleware");
const {
  ACCOUNT_BANNED_CODE,
  ACCOUNT_BANNED_MESSAGE,
} = require("../utils/accountBan");

const response = () => ({
  statusCode: null,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("banned login returns the Customer Care error only after valid credentials", async (t) => {
  const originalFindOne = Users.findOne;
  const user = {
    _id: "test-user",
    email: "banned@example.com",
    password: await bcrypt.hash("correct-password", 4),
    isBanned: { status: true, reason: "Internal moderation detail" },
  };
  Users.findOne = () => ({
    select: async () => user,
  });
  t.after(() => {
    Users.findOne = originalFindOne;
  });

  const bannedRes = response();
  await loginUser(
    {
      body: {
        identifier: "banned@example.com",
        password: "correct-password",
      },
    },
    bannedRes,
  );
  assert.equal(bannedRes.statusCode, 403);
  assert.equal(bannedRes.body.code, ACCOUNT_BANNED_CODE);
  assert.equal(bannedRes.body.message, ACCOUNT_BANNED_MESSAGE);
  assert.equal(JSON.stringify(bannedRes.body).includes("Internal moderation detail"), false);

  const invalidPasswordRes = response();
  await loginUser(
    {
      body: {
        identifier: "banned@example.com",
        password: "wrong-password",
      },
    },
    invalidPasswordRes,
  );
  assert.equal(invalidPasswordRes.statusCode, 400);
  assert.deepEqual(invalidPasswordRes.body, { message: "Invalid credentials" });
});

test("HTTP auth rejects existing JWTs when the user is banned", async (t) => {
  const originalVerify = jwt.verify;
  const originalFindById = Users.findById;
  jwt.verify = () => ({ userId: "banned-user" });
  Users.findById = () => ({
    select: async () => ({ isBanned: { status: true } }),
  });
  t.after(() => {
    jwt.verify = originalVerify;
    Users.findById = originalFindById;
  });

  const res = response();
  let nextCalled = false;
  await authMiddleware(
    { headers: { authorization: "Bearer valid-token" } },
    res,
    () => {
      nextCalled = true;
    },
  );

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, ACCOUNT_BANNED_CODE);
  assert.equal(res.body.message, ACCOUNT_BANNED_MESSAGE);
});

test("Socket.IO auth rejects banned users and accepts active users", async (t) => {
  const originalVerify = jwt.verify;
  const originalFindById = Users.findById;
  jwt.verify = () => ({ userId: "socket-user", role: "user" });
  let banned = true;
  Users.findById = () => ({
    select: async () => ({ isBanned: { status: banned } }),
  });
  t.after(() => {
    jwt.verify = originalVerify;
    Users.findById = originalFindById;
  });

  const socket = {
    handshake: { auth: { token: "socket-token" }, headers: {} },
  };
  let bannedError;
  await socketAuthMiddleware(socket, (error) => {
    bannedError = error;
  });
  assert.equal(bannedError.message, ACCOUNT_BANNED_MESSAGE);
  assert.equal(socket.user, undefined);

  banned = false;
  let activeError = "not called";
  await socketAuthMiddleware(socket, (error) => {
    activeError = error;
  });
  assert.equal(activeError, undefined);
  assert.deepEqual(socket.user, { userId: "socket-user", role: "user" });
});
