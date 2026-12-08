const express = require("express");
const { rateLimit } = require("express-rate-limit");
const authMiddleware = require("../middleware/authMiddleware");
const supportCaseUploadMiddleware = require("../middleware/supportCaseUploadMiddleware");
const portfolioSupportCallbackAuthMiddleware = require("../middleware/portfolioSupportCallbackAuthMiddleware");
const createAppIntegrationAuthMiddleware = require("../middleware/appIntegrationAuthMiddleware");
const {
  applyExternalSupportCaseAction,
  createSupportCase,
  getCustomerSupportCase,
  listCustomerSupportCases,
  retryCustomerSupportCaseDelivery,
} = require("../controllers/supportCaseController");

const router = express.Router();
const callbackLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

router.post(
  "/integration/cases/:caseId/actions",
  callbackLimiter,
  createAppIntegrationAuthMiddleware(
    "support:callback",
    portfolioSupportCallbackAuthMiddleware,
  ),
  applyExternalSupportCaseAction,
);
router.get("/cases", authMiddleware, listCustomerSupportCases);
router.get("/cases/:caseId", authMiddleware, getCustomerSupportCase);
router.post(
  "/cases/:caseId/retry",
  authMiddleware,
  retryCustomerSupportCaseDelivery,
);
router.post(
  "/cases",
  authMiddleware,
  supportCaseUploadMiddleware,
  createSupportCase,
);

module.exports = router;
