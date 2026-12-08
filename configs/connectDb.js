const mongoose = require("mongoose");

const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

const isTransientNetworkError = (error, visited = new Set()) => {
  if (!error || typeof error !== "object" || visited.has(error)) return false;
  visited.add(error);

  if (
    error.name === "MongoNetworkError" ||
    error.name === "MongoNetworkTimeoutError" ||
    TRANSIENT_NETWORK_ERROR_CODES.has(error.code)
  ) {
    return true;
  }

  const nestedErrors = [error.cause, error.reason, error.error];
  const servers = error.reason?.servers;
  if (servers && typeof servers.values === "function") {
    for (const server of servers.values()) {
      nestedErrors.push(server?.error);
    }
  }

  return nestedErrors.some((nestedError) =>
    isTransientNetworkError(nestedError, visited),
  );
};

const retryDelay = (attempt) =>
  Math.min(
    RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 5),
    RETRY_MAX_MS,
  );

const connectDb = async (url) => {
  let attempt = 0;
  while (true) {
    try {
      await mongoose.connect(url);
      console.log("✅ MongoDB connected successfully");
      return;
    } catch (error) {
      if (!isTransientNetworkError(error)) {
        console.error("❌ MongoDB connection error:", error);
        throw error;
      }

      attempt += 1;
      const delay = retryDelay(attempt);
      console.error(
        `❌ MongoDB network connection failed; retrying in ${delay}ms (attempt ${attempt}).`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
};

module.exports = { connectDb };