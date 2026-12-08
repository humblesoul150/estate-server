const express = require("express");
const { rateLimit } = require("express-rate-limit");
const authMiddleware = require("../middleware/authMiddleware");
const {
  getUnreadCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  deleteNotification,
  deleteAllNotifications,
  registerDeviceToken,
  removeDeviceToken,
  cleanupDeviceToken,
} = require("../controllers/notificationController");

const router = express.Router();
const deviceTokenCleanupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many device cleanup requests. Please try again later." },
});

router.get("/unread-count", authMiddleware, getUnreadCount);
router.get("/", authMiddleware, listNotifications);
router.post("/device-token", authMiddleware, registerDeviceToken);
router.delete("/device-token/cleanup", deviceTokenCleanupLimiter, cleanupDeviceToken);
router.delete("/device-token", authMiddleware, removeDeviceToken);
router.patch("/read-all", authMiddleware, markAllNotificationsRead);
router.patch("/:notificationId/read", authMiddleware, markNotificationRead);
router.delete("/", authMiddleware, deleteAllNotifications);
router.delete("/:notificationId", authMiddleware, deleteNotification);

module.exports = router;
