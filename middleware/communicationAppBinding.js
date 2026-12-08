const requireCommunicationApp = (req, res, next) => {
  const configured =
    req.appIntegration?.portfolioAppId ||
    process.env.PORTFOLIO_COMMUNICATIONS_APP_ID ||
    "";
  if (!/^[a-f\d]{24}$/i.test(configured)) {
    return res.status(503).json({
      code: "COMMUNICATIONS_APP_NOT_CONFIGURED",
      message: "Communications app binding is not configured.",
    });
  }
  const requestedAppId = req.body?.appId || req.query?.appId;
  if (
    requestedAppId !== undefined &&
    (typeof requestedAppId !== "string" ||
      requestedAppId.toLowerCase() !== configured.toLowerCase())
  ) {
    return res.status(403).json({
      code: "COMMUNICATIONS_APP_MISMATCH",
      message: "This integration credential is not authorized for the requested app.",
    });
  }
  req.communicationAppId = configured;
  return next();
};

module.exports = { requireCommunicationApp };
