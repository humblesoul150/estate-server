const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { connectDb } = require("../configs/connectDb");

test("database connection retries transient network errors", async (t) => {
  const originalConnect = mongoose.connect;
  const originalError = console.error;
  const networkError = Object.assign(new Error("connection timed out"), {
    name: "MongoNetworkError",
    code: "ETIMEDOUT",
  });
  let attempts = 0;

  mongoose.connect = async () => {
    attempts += 1;
    if (attempts === 1) throw networkError;
  };
  console.error = () => {};

  t.after(() => {
    mongoose.connect = originalConnect;
    console.error = originalError;
  });

  await connectDb("mongodb://test");
  assert.equal(attempts, 2);
});

test("database connection does not retry permanent configuration errors", async (t) => {
  const originalConnect = mongoose.connect;
  const originalError = console.error;
  const authError = Object.assign(new Error("authentication failed"), {
    name: "MongoServerError",
    code: 18,
  });
  let attempts = 0;

  mongoose.connect = async () => {
    attempts += 1;
    throw authError;
  };
  console.error = () => {};

  t.after(() => {
    mongoose.connect = originalConnect;
    console.error = originalError;
  });

  await assert.rejects(connectDb("mongodb://test"), authError);
  assert.equal(attempts, 1);
});
