const express = require("express");
const {
  updateAvatar,
  removeAvatar,
  updateProfile,
  getPublicProfile,
  changePassword,
  verifyCurrentPassword,
  deleteAccount,
  getSavedProperties,
  toggleSavedProperty,
  saveProperty,
  unsaveProperty,
  getSearchHistory,
  addSearchHistory,
  clearSearchHistory,
  getNotificationPreferences,
  updateNotificationPreferences,
  assignPortfolioApp,
  getPublicProfilesBatch,
} = require("../controllers/userController");
const authMiddleware = require("../middleware/authMiddleware");
const upload = require("../middleware/uploadMiddleware");
const {
  getUserSubscriptionPlans,
} = require("../controllers/subscriptionPlanController");
const {
  createUserSubscription,
  getCurrentUserSubscription,
  listUserSubscriptionHistory,
  requestUserSubscriptionPlanChange,
} = require("../controllers/subscriptionController");

const router = express.Router();

router.get("/me/saved", authMiddleware, getSavedProperties);
router.put("/me/saved/:propertyId", authMiddleware, saveProperty);
router.delete("/me/saved/:propertyId", authMiddleware, unsaveProperty);
router.patch("/me/saved/:propertyId", authMiddleware, toggleSavedProperty);
router.get("/me/search-history", authMiddleware, getSearchHistory);
router.post("/me/search-history", authMiddleware, addSearchHistory);
router.delete("/me/search-history", authMiddleware, clearSearchHistory);
router.get("/me/subscription-plans", authMiddleware, getUserSubscriptionPlans);
router.post("/me/subscriptions", authMiddleware, createUserSubscription);
router.get("/me/subscriptions/current", authMiddleware, getCurrentUserSubscription);
router.get("/me/subscriptions/history", authMiddleware, listUserSubscriptionHistory);
router.post(
  "/me/subscriptions/:subscriptionId/plan-change",
  authMiddleware,
  requestUserSubscriptionPlanChange,
);
router.post("/public/batch", getPublicProfilesBatch);
router.get(
  "/me/notification-preferences",
  authMiddleware,
  getNotificationPreferences,
);
router.patch(
  "/me/notification-preferences",
  authMiddleware,
  updateNotificationPreferences,
);
router.get("/:userId/public", getPublicProfile);
router.patch(
  "/me/avatar",
  authMiddleware,
  upload.single("avatar"),
  updateAvatar,
);
router.delete("/me/avatar", authMiddleware, removeAvatar);
router.patch("/me", authMiddleware, updateProfile);
router.patch("/me/password", authMiddleware, changePassword);
router.post("/me/verify-password", authMiddleware, verifyCurrentPassword);
router.delete("/me", authMiddleware, deleteAccount);
router.patch(
  "/integration-apps/users/:userId",
  authMiddleware,
  assignPortfolioApp,
);

module.exports = router;
