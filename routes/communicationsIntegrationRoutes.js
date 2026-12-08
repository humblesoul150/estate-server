const express = require("express");
const { rateLimit } = require("express-rate-limit");
const communicationsIntegrationAuth = require("../middleware/communicationsIntegrationAuthMiddleware");
const createAppIntegrationAuthMiddleware = require("../middleware/appIntegrationAuthMiddleware");
const { requireCommunicationApp } = require("../middleware/communicationAppBinding");
const {
  createAnnouncement,
  createDirectMessage,
  getIntegrationCommunications,
} = require("../controllers/communicationsIntegrationController");

const router = express.Router();
const communicationLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many communications requests. Please try again shortly." },
});

const readAuth = createAppIntegrationAuthMiddleware(
  "communications:read",
  communicationsIntegrationAuth,
);
const writeAuth = createAppIntegrationAuthMiddleware(
  "communications:write",
  communicationsIntegrationAuth,
);

router.get(
  "/",
  communicationLimiter,
  readAuth,
  requireCommunicationApp,
  getIntegrationCommunications,
);
router.post(
  "/announcements",
  communicationLimiter,
  writeAuth,
  requireCommunicationApp,
  createAnnouncement,
);
router.post(
  "/direct-messages",
  communicationLimiter,
  writeAuth,
  requireCommunicationApp,
  createDirectMessage,
);

module.exports = router;
