const mongoose = require("mongoose");
const Users = require("../models/user");
const logger = require("../configs/logger");
const resolveUserPortfolioAppId = require("../utils/resolveUserPortfolioApp");
const {
  getExternalSubscriptionPlans,
} = require("../utils/externalSubscriptionPlans");

exports.getUserSubscriptionPlans = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const userId = req.user?.userId;
  if (!mongoose.isValidObjectId(userId)) {
    return res.status(401).json({
      success: false,
      code: "AUTHENTICATION_REQUIRED",
      message: "Authentication required.",
    });
  }

  try {
    const user = await Users.findById(userId).select("portfolioAppId");
    if (!user) {
      return res.status(401).json({
        success: false,
        code: "AUTHENTICATION_REQUIRED",
        message: "Authentication required.",
      });
    }

    const portfolioAppId = await resolveUserPortfolioAppId(user);
    if (!portfolioAppId) {
      const configured = Boolean(process.env.PORTFOLIO_APP_INTEGRATIONS_JSON);
      return res.status(configured ? 409 : 503).json({
        success: false,
        code: configured
          ? "APP_ASSOCIATION_REQUIRED"
          : "APP_INTEGRATION_NOT_CONFIGURED",
        message: configured
          ? "Your account must be assigned to an app before loading subscription tiers."
          : "Subscription tiers are not configured for this app.",
      });
    }

    const plans = await getExternalSubscriptionPlans(portfolioAppId);
    return res.status(200).json({ success: true, plans });
  } catch (error) {
    const statusCode = error?.statusCode === 502 ? 502 : 503;
    logger.error("Subscription tier retrieval failed", {
      code: error?.code || "UNKNOWN_ERROR",
      externalStatus: error?.externalStatus,
      statusCode,
    });
    return res.status(statusCode).json({
      success: false,
      code: error?.code || "SUBSCRIPTION_TIERS_UNAVAILABLE",
      message: statusCode === 502
        ? "Portfolio returned an invalid response for subscription tiers."
        : "Subscription tiers are temporarily unavailable.",
    });
  }
};
