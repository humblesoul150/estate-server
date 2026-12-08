const jwt = require("jsonwebtoken");
const Users = require("../models/user");
const logger = require("../configs/logger");
const { ACCOUNT_BANNED_MESSAGE } = require("../utils/accountBan");

module.exports = async (socket, next) => {
  try {
    const authToken = socket.handshake.auth?.token;
    const headerToken = socket.handshake.headers.authorization?.replace(
      /^Bearer\s+/i,
      "",
    );
    const token = authToken || headerToken;
    if (!token) return next(new Error("Authentication required"));

    const claims = jwt.verify(token, process.env.JWT_SECRET);
    const user = await Users.findById(claims.userId).select("isBanned.status");
    if (!user) return next(new Error("Invalid or expired token"));
    if (user.isBanned?.status) {
      return next(new Error(ACCOUNT_BANNED_MESSAGE));
    }

    socket.user = claims;
    return next();
  } catch (error) {
    if (
      error.name === "JsonWebTokenError" ||
      error.name === "TokenExpiredError"
    ) {
      return next(new Error("Invalid or expired token"));
    }
    logger.error("Socket authentication lookup failed", {
      message: error.message,
    });
    return next(new Error("Unable to authenticate socket"));
  }
};
