const express = require("express");
const { rateLimit } = require("express-rate-limit");
const {
  getPublishedLegalDocument,
  listPublishedLegalDocuments,
} = require("../controllers/publicLegalDocumentProxyController");

const router = express.Router();
const legalDocumentReadLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many legal document requests. Try again shortly.",
  },
});

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  return next();
});
router.get("/:slug/legal-documents", legalDocumentReadLimit, listPublishedLegalDocuments);
router.get("/:slug/legal-documents/:type", legalDocumentReadLimit, getPublishedLegalDocument);

module.exports = router;
