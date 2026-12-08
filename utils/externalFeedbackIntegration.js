const axios = require("axios");
const { findPortfolioAppIntegration } = require("./portfolioAppIntegrations");

const MAX_RESPONSE_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

const integrationError = (code, message) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

const getExternalFeedbackConfig = (portfolioAppId) => {
  const appIntegration = portfolioAppId
    ? findPortfolioAppIntegration(portfolioAppId)
    : null;
  if (appIntegration) {
    return {
      endpoint: `${appIntegration.portfolioApiBaseUrl}/api/integrations/feedback`,
      apiKey: appIntegration.portfolioApiKey,
    };
  }
  if (portfolioAppId) {
    const error = integrationError(
      "FEEDBACK_INTEGRATION_NOT_CONFIGURED",
      "The Portfolio feedback integration is not configured for this app.",
    );
    throw error;
  }
  if (
    process.env.PORTFOLIO_APP_INTEGRATIONS_JSON ||
    process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS !== "true"
  ) {
    throw integrationError(
      "FEEDBACK_INTEGRATION_NOT_CONFIGURED",
      "External feedback integration is not configured for this app.",
    );
  }

  const endpoint = process.env.EXTERNAL_FEEDBACK_ENDPOINT_URL;
  const apiKey = process.env.EXTERNAL_FEEDBACK_API_KEY;
  if (
    !endpoint ||
    !apiKey ||
    Buffer.byteLength(apiKey, "utf8") < 32 ||
    apiKey === process.env.EXTERNAL_SUPPORT_API_KEY ||
    apiKey === process.env.INTEGRATION_API_KEY ||
    apiKey === process.env.INTEGRATION_BAN_API_KEY ||
    apiKey === process.env.PORTFOLIO_SUPPORT_CALLBACK_API_KEY ||
    apiKey === process.env.PORTFOLIO_COMMUNICATIONS_API_KEY
  ) {
    throw integrationError(
      "FEEDBACK_INTEGRATION_NOT_CONFIGURED",
      "External feedback integration is not configured.",
    );
  }

  let parsedEndpoint;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    throw integrationError(
      "FEEDBACK_INTEGRATION_INVALID_CONFIG",
      "External feedback endpoint URL is invalid.",
    );
  }

  if (
    !["https:", ...(process.env.NODE_ENV === "production" ? [] : ["http:"])].includes(
      parsedEndpoint.protocol,
    ) ||
    parsedEndpoint.username ||
    parsedEndpoint.password
  ) {
    throw integrationError(
      "FEEDBACK_INTEGRATION_INVALID_CONFIG",
      "External feedback endpoint URL is invalid.",
    );
  }

  return { endpoint: parsedEndpoint.toString(), apiKey };
};

const postExternalFeedback = async (payload, feedbackId, config) => {
  const response = await axios.post(config.endpoint, payload, {
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": config.apiKey,
      "Idempotency-Key": feedbackId,
    },
    timeout: REQUEST_TIMEOUT_MS,
    maxContentLength: MAX_RESPONSE_BYTES,
    maxBodyLength: MAX_RESPONSE_BYTES,
    maxRedirects: 0,
    validateStatus: () => true,
  });

  if (response.status < 200 || response.status >= 300) {
    const error = new Error("External feedback service rejected the submission.");
    error.externalStatus = response.status;
    throw error;
  }

  return { status: response.status };
};

module.exports = { getExternalFeedbackConfig, postExternalFeedback };
