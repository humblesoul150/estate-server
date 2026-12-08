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
} = require("../controllers/userController");
const authMiddleware = require("../middleware/authMiddleware");
const upload = require("../middleware/uploadMiddleware");

const router = express.Router();

router.get("/me/saved", authMiddleware, getSavedProperties);
router.put("/me/saved/:propertyId", authMiddleware, saveProperty);
router.delete("/me/saved/:propertyId", authMiddleware, unsaveProperty);
router.patch("/me/saved/:propertyId", authMiddleware, toggleSavedProperty);
router.get("/me/search-history", authMiddleware, getSearchHistory);
router.post("/me/search-history", authMiddleware, addSearchHistory);
router.delete("/me/search-history", authMiddleware, clearSearchHistory);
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
