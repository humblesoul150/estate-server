const axios = require("axios");

const MAX_RESPONSE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const LEGAL_DOCUMENT_TYPES = new Set([
  "terms",
  "privacy",
  "cookies",
  "safety",
  "refunds",
  "other",
]);

const legalError = (code, statusCode, message) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

const isNullableString = (value) => value === null || typeof value === "string";

const serializeLegalDocument = (document, expectedType) => {
  if (
    !document ||
    typeof document !== "object" ||
    Array.isArray(document) ||
    !LEGAL_DOCUMENT_TYPES.has(document.type) ||
    (expectedType && document.type !== expectedType) ||
    typeof document.title !== "string" ||
    typeof document.versionNumber !== "number" ||
    !Number.isFinite(document.versionNumber) ||
    document.versionNumber < 1 ||
    !isNullableString(document.effectiveAt) ||
    !isNullableString(document.publishedAt) ||
    !Array.isArray(document.sections)
  ) {
    throw legalError(
      "PORTFOLIO_LEGAL_INVALID_RESPONSE",
      502,
      "Portfolio returned an invalid published legal document.",
    );
  }

  const sections = document.sections.map((section) => {
    if (
      !section ||
      typeof section !== "object" ||
      Array.isArray(section) ||
      typeof section.title !== "string" ||
      typeof section.description !== "string" ||
      typeof section.content !== "string" ||
      typeof section.sortOrder !== "number" ||
      !Number.isFinite(section.sortOrder) ||
      section.sortOrder < 0
    ) {
      throw legalError(
        "PORTFOLIO_LEGAL_INVALID_RESPONSE",
        502,
        "Portfolio returned an invalid published legal document.",
      );
    }
    return {
      title: section.title,
      description: section.description,
      content: section.content,
      sortOrder: section.sortOrder,
    };
  });

  return {
    type: document.type,
    title: document.title,
    versionNumber: document.versionNumber,
    effectiveAt: document.effectiveAt,
    publishedAt: document.publishedAt,
    sections,
  };
};

const validateApp = (app, expectedSlug) => {
  if (
    !app ||
    typeof app !== "object" ||
    Array.isArray(app) ||
    typeof app.name !== "string" ||
    !app.name.trim() ||
    app.slug !== expectedSlug
  ) {
    throw legalError(
      "PORTFOLIO_LEGAL_INVALID_RESPONSE",
      502,
      "Portfolio returned an invalid published legal document response.",
    );
  }
  return { name: app.name, slug: app.slug };
};

const validateEnvelope = (response, expectedSlug) => {
  const body = response?.data;
  if (
    response?.status !== 200 ||
    !body ||
    typeof body !== "object" ||
    body.success !== true ||
    !body.data ||
    typeof body.data !== "object"
  ) {
    throw legalError(
      "PORTFOLIO_LEGAL_INVALID_RESPONSE",
      502,
      "Portfolio returned an invalid published legal document response.",
    );
  }
  return {
    message: typeof body.message === "string"
      ? body.message
      : "Published legal documents retrieved successfully.",
    data: {
      app: validateApp(body.data.app, expectedSlug),
    },
    timestamp: typeof body.timestamp === "string"
      ? body.timestamp
      : new Date().toISOString(),
  };
};

const getPortfolioLegalResponse = async (
  integration,
  path,
  serializeData,
) => {
  let response;
  try {
    response = await axios.get(
      `${integration.portfolioApiBaseUrl}/api/public/apps/${encodeURIComponent(integration.portfolioAppSlug)}/legal-documents${path}`,
      {
        headers: { Accept: "application/json" },
        timeout: REQUEST_TIMEOUT_MS,
        maxContentLength: MAX_RESPONSE_BYTES,
        maxRedirects: 0,
        validateStatus: () => true,
      },
    );
  } catch {
    throw legalError(
      "PORTFOLIO_LEGAL_UPSTREAM_UNAVAILABLE",
      503,
      "Portfolio legal documents are temporarily unavailable.",
    );
  }

  if (response?.status === 404) {
    throw legalError(
      "PUBLISHED_LEGAL_DOCUMENT_NOT_FOUND",
      404,
      "Published legal document not found.",
    );
  }
  if (response?.status !== 200) {
    throw legalError(
      "PORTFOLIO_LEGAL_UPSTREAM_FAILURE",
      502,
      "Portfolio could not provide published legal documents.",
    );
  }

  const envelope = validateEnvelope(response, integration.portfolioAppSlug);
  const data = serializeData(response.data.data);
  return {
    success: true,
    message: envelope.message,
    data: { app: envelope.data.app, ...data },
    timestamp: envelope.timestamp,
  };
};

const getPublishedLegalDocuments = (integration) =>
  getPortfolioLegalResponse(integration, "", (data) => {
    if (!Array.isArray(data.documents)) {
      throw legalError(
        "PORTFOLIO_LEGAL_INVALID_RESPONSE",
        502,
        "Portfolio returned an invalid published legal documents list.",
      );
    }
    return {
      documents: data.documents.map((document) =>
        serializeLegalDocument(document),
      ),
    };
  });

const getPublishedLegalDocument = (integration, type) =>
  getPortfolioLegalResponse(
    integration,
    `/${encodeURIComponent(type)}`,
    (data) => ({
      document: serializeLegalDocument(data.document, type),
    }),
  );

module.exports = {
  getPublishedLegalDocument,
  getPublishedLegalDocuments,
  LEGAL_DOCUMENT_TYPES,
};
