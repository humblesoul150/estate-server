const express = require("express");
const { rateLimit } = require("express-rate-limit");
const integrationAuthMiddleware = require("../middleware/integrationAuthMiddleware");
const integrationBanAuthMiddleware = require("../middleware/integrationBanAuthMiddleware");
const createAppIntegrationAuthMiddleware = require("../middleware/appIntegrationAuthMiddleware");
const {
  middleware: integrationCorsMiddleware,
} = require("../middleware/integrationCorsMiddleware");
const {
  listIntegrationUsers,
  getServerHealth,
  banUser,
  unbanUser,
} = require("../controllers/integrationController");

const router = express.Router();

const integrationExportLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: "Too many integration requests. Please try again shortly.",
  },
});

const integrationBanLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: "Too many ban-management requests. Please try again shortly.",
  },
});

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  return next();
});
router.use(integrationCorsMiddleware);
const usersReadAuth = createAppIntegrationAuthMiddleware(
  "users:read",
  integrationAuthMiddleware,
);
const usersBanAuth = createAppIntegrationAuthMiddleware(
  "users:ban",
  integrationBanAuthMiddleware,
);
const healthAuth = createAppIntegrationAuthMiddleware(
  "health:read",
  integrationAuthMiddleware,
);
router.get(
  "/users",
  integrationExportLimiter,
  usersReadAuth,
  listIntegrationUsers,
);

router.get("/health", healthAuth, getServerHealth);

router.put(
  "/users/:userId/ban",
  integrationBanLimiter,
  usersBanAuth,
  banUser,
);
router.delete(
  "/users/:userId/unban",
  integrationBanLimiter,
  usersBanAuth,
  unbanUser,
);

module.exports = router;
