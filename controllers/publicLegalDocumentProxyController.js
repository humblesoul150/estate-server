const logger = require("../configs/logger");
const {
  findPortfolioAppIntegrationBySlug,
} = require("../utils/portfolioAppIntegrations");
const {
  getPublishedLegalDocument,
  getPublishedLegalDocuments,
  LEGAL_DOCUMENT_TYPES,
} = require("../utils/externalLegalDocuments");

const APP_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const notFound = (res) =>
  res.status(404).json({
    success: false,
    message: "Published legal document not found.",
  });

const handleProxyError = (res, error) => {
  if (error?.statusCode === 404) return notFound(res);
  const statusCode = error?.statusCode === 502 ? 502 : 503;
  logger.error("Public legal document proxy failed", {
    code: error?.code || "UNKNOWN_ERROR",
    statusCode,
  });
  return res.status(statusCode).json({
    success: false,
    message: statusCode === 502
      ? "Published legal documents could not be validated."
      : "Published legal documents are temporarily unavailable.",
  });
};

const getConfiguredIntegration = (slug, res) => {
  if (typeof slug !== "string" || !APP_SLUG_PATTERN.test(slug)) {
    notFound(res);
    return null;
  }
  const integration = findPortfolioAppIntegrationBySlug(slug);
  if (!integration) {
    notFound(res);
    return null;
  }
  return integration;
};

exports.listPublishedLegalDocuments = async (req, res) => {
  try {
    const integration = getConfiguredIntegration(req.params.slug, res);
    if (!integration) return;
    const response = await getPublishedLegalDocuments(integration);
    return res.status(200).json(response);
  } catch (error) {
    return handleProxyError(res, error);
  }
};

exports.getPublishedLegalDocument = async (req, res) => {
  try {
    const integration = getConfiguredIntegration(req.params.slug, res);
    if (!integration) return;
    if (!LEGAL_DOCUMENT_TYPES.has(req.params.type)) return notFound(res);
    const response = await getPublishedLegalDocument(
      integration,
      req.params.type,
    );
    return res.status(200).json(response);
  } catch (error) {
    return handleProxyError(res, error);
  }
};
