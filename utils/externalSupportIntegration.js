const axios = require("axios");
const { findPortfolioAppIntegration } = require("./portfolioAppIntegrations");

const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

const getExternalSupportConfig = (portfolioAppId) => {
  const appIntegration = portfolioAppId
    ? findPortfolioAppIntegration(portfolioAppId)
    : null;
  if (appIntegration) {
    return {
      endpoint: `${appIntegration.portfolioApiBaseUrl}/api/integrations/support/cases`,
      apiKey: appIntegration.portfolioApiKey,
    };
  }
  if (portfolioAppId) {
    const error = new Error("The Portfolio support integration is not configured for this app.");
    error.status = 503;
    throw error;
  }
  if (
    process.env.PORTFOLIO_APP_INTEGRATIONS_JSON ||
    process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS !== "true"
  ) {
    const error = new Error("The Portfolio support integration is not configured for this app.");
    error.status = 503;
    throw error;
  }

  const endpoint = process.env.EXTERNAL_SUPPORT_ENDPOINT_URL;
  const apiKey = process.env.EXTERNAL_SUPPORT_API_KEY;
  if (
    !endpoint ||
    !apiKey ||
    Buffer.byteLength(apiKey, "utf8") < 32 ||
    apiKey === process.env.INTEGRATION_API_KEY ||
    apiKey === process.env.INTEGRATION_BAN_API_KEY
  ) {
    const error = new Error("External support integration is not configured.");
    error.status = 503;
    throw error;
  }

  let parsedEndpoint;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    const error = new Error("External support endpoint URL is invalid.");
    error.status = 503;
    throw error;
  }

  if (
    !["https:", ...(process.env.NODE_ENV === "production" ? [] : ["http:"])].includes(
      parsedEndpoint.protocol,
    ) ||
    parsedEndpoint.username ||
    parsedEndpoint.password
  ) {
    const error = new Error("External support endpoint URL is invalid.");
    error.status = 503;
    throw error;
  }

  return { endpoint: parsedEndpoint.toString(), apiKey };
};

const validateExternalSupportResponse = (response) => {
  const data = response?.data;
  if (
    response?.status !== 201 ||
    !data ||
    typeof data !== "object" ||
    data.success !== true ||
    typeof data.message !== "string" ||
    !data.message.trim() ||
    !data.case ||
    typeof data.case !== "object" ||
    typeof data.case.id !== "string" ||
    !data.case.id.trim()
  ) {
    const error = new Error(
      "External support service returned an unexpected response.",
    );
    error.status = 502;
    error.externalStatus = response?.status;
    throw error;
  }

  return {
    message: data.message.trim(),
    externalCaseId: data.case.id.trim(),
  };
};

const postExternalSupportCase = async (payload, caseId, config) => {
  const response = await axios.post(config.endpoint, payload, {
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": config.apiKey,
      "Idempotency-Key": caseId,
    },
    timeout: REQUEST_TIMEOUT_MS,
    maxContentLength: MAX_RESPONSE_BYTES,
    maxBodyLength: MAX_RESPONSE_BYTES,
    maxRedirects: 0,
    validateStatus: () => true,
  });

  return validateExternalSupportResponse(response);
};

module.exports = {
  getExternalSupportConfig,
  postExternalSupportCase,
  validateExternalSupportResponse,
};
