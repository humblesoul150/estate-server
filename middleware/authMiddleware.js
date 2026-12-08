const jwt = require("jsonwebtoken");
const Users = require("../models/user");
const logger = require("../configs/logger");
const {
  ACCOUNT_BANNED_CODE,
  ACCOUNT_BANNED_MESSAGE,
} = require("../utils/accountBan");

module.exports = async (req, res, next) => {
  const authorization = req.headers.authorization;
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice(7)
    : null;

  if (!token) {
    return res.status(401).json({ message: "Authentication required" });
  }

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    const user = await Users.findById(req.user.userId).select("isBanned.status");
    if (!user) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
    if (user.isBanned?.status) {
      return res.status(403).json({
        code: ACCOUNT_BANNED_CODE,
        message: ACCOUNT_BANNED_MESSAGE,
      });
    }
    return next();
  } catch (error) {
    if (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError") {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
    logger.error("User authentication lookup failed", { message: error.message });
    return res.status(500).json({ message: "Unable to authenticate request" });
  }
};
