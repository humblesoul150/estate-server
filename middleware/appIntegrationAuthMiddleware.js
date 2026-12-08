const {
  authenticateEstateApiKey,
  getPortfolioAppIntegrations,
} = require("../utils/portfolioAppIntegrations");

const createAppIntegrationAuthMiddleware = (requiredScope, legacyMiddleware) => (
  req,
  res,
  next,
) => {
  if (!process.env.PORTFOLIO_APP_INTEGRATIONS_JSON) {
    if (process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS !== "true") {
      return res.status(503).json({
        code: "APP_INTEGRATION_NOT_CONFIGURED",
        message: "App integration credentials are not configured.",
      });
    }
    if (!legacyMiddleware) {
      return res.status(503).json({
        code: "APP_INTEGRATION_NOT_CONFIGURED",
        message: "App integration credentials are not configured.",
      });
    }
    return legacyMiddleware(req, res, () => {
      req.appIntegration = {
        portfolioAppId: process.env.PORTFOLIO_COMMUNICATIONS_APP_ID || null,
        scopes: [requiredScope],
        legacy: true,
      };
      return next();
    });
  }

  try {
    getPortfolioAppIntegrations();
    const integration = authenticateEstateApiKey(req.get("X-API-Key"));
    if (!integration) {
      return res.status(401).json({
        code: "INVALID_INTEGRATION_CREDENTIALS",
        message: "Invalid integration credentials.",
      });
    }
    if (!integration.scopes.includes(requiredScope)) {
      return res.status(403).json({
        code: "INTEGRATION_SCOPE_REQUIRED",
        message: "This integration credential is not authorized for this endpoint.",
      });
    }
    req.appIntegration = {
      portfolioAppId: integration.portfolioAppId,
      scopes: integration.scopes,
      legacy: false,
    };
    return next();
  } catch (error) {
    console.error("App integration configuration is invalid:", error.code || error.name);
    return res.status(503).json({
      code: "APP_INTEGRATION_NOT_CONFIGURED",
      message: "App integration credentials are not configured correctly.",
    });
  }
};

module.exports = createAppIntegrationAuthMiddleware;
