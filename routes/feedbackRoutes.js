const express = require("express");
const authMiddleware = require("../middleware/authMiddleware");
const { createFeedback } = require("../controllers/feedbackController");

const router = express.Router();

router.post("/", authMiddleware, createFeedback);

module.exports = router;
