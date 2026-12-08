const {
  getPortfolioAppIntegrations,
} = require("./portfolioAppIntegrations");

const resolveUserPortfolioAppId = async (user) => {
  if (user.portfolioAppId) return String(user.portfolioAppId);

  const integrations = getPortfolioAppIntegrations();
  if (integrations.length !== 1) return null;

  const portfolioAppId = integrations[0].portfolioAppId;
  user.portfolioAppId = portfolioAppId;
  await user.save();
  return portfolioAppId;
};

module.exports = resolveUserPortfolioAppId;
