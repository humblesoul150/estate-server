const express = require("express");
const { rateLimit } = require("express-rate-limit");
const {
  createMarketplaceProperty,
  getMarketplaceProperties,
  getMarketplacePropertiesForReview,
  moderateMarketplaceProperty,
  archiveMarketplaceProperty,
  unarchiveMarketplaceProperty,
  updateMarketplaceProperty,
  bulkUpdateMarketplaceUnits,
  archiveMarketplaceUnit,
  restoreMarketplaceUnit,
  updateMarketplaceUnitImages,
  deleteMarketplaceProperty,
} = require("../controllers/propertyController");
const authMiddleware = require("../middleware/authMiddleware");
const upload = require("../middleware/uploadMiddleware");

const router = express.Router();

const propertyFeedLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many property requests. Please try again shortly." },
});

const requireAdmin = (req, res, next) => {
  if (!["admin", "landlord", "propertyManager"].includes(req.user?.role)) {
    return res.status(403).json({ message: "Administrator access required." });
  }
  return next();
};

router.get("/marketplace", propertyFeedLimiter, getMarketplaceProperties);
router.post(
  "/marketplace",
  authMiddleware,
  requireAdmin,
  upload.array("images", 60),
  createMarketplaceProperty,
);
router.get(
  "/marketplace/manage",
  authMiddleware,
  requireAdmin,
  getMarketplacePropertiesForReview,
);
router.patch(
  "/marketplace/:propertyId",
  authMiddleware,
  requireAdmin,
  upload.array("images", 60),
  updateMarketplaceProperty,
);
router.patch(
  "/marketplace/:propertyId/units/bulk",
  authMiddleware,
  requireAdmin,
  bulkUpdateMarketplaceUnits,
);
router.patch(
  "/marketplace/:propertyId/units/:unitId/images",
  authMiddleware,
  requireAdmin,
  upload.array("images", 5),
  updateMarketplaceUnitImages,
);
router.patch(
  "/marketplace/:propertyId/units/:unitId/archive",
  authMiddleware,
  requireAdmin,
  archiveMarketplaceUnit,
);
router.patch(
  "/marketplace/:propertyId/units/:unitId/restore",
  authMiddleware,
  requireAdmin,
  restoreMarketplaceUnit,
);
router.delete(
  "/marketplace/:propertyId",
  authMiddleware,
  requireAdmin,
  deleteMarketplaceProperty,
);
router.patch(
  "/marketplace/:propertyId/moderation",
  authMiddleware,
  requireAdmin,
  moderateMarketplaceProperty,
);
router.patch(
  "/marketplace/:propertyId/archive",
  authMiddleware,
  requireAdmin,
  archiveMarketplaceProperty,
);
router.patch(
  "/marketplace/:propertyId/unarchive",
  authMiddleware,
  requireAdmin,
  unarchiveMarketplaceProperty,
);
router.get("/all", propertyFeedLimiter, getMarketplaceProperties);

module.exports = router;
