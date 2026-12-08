const { createHash, randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const Users = require("../models/user");
const FeedbackSubmission = require("../models/feedbackSubmission");
const logger = require("../configs/logger");
const buildExternalFeedbackPayload = require("../utils/feedbackPayload");
const resolveUserPortfolioAppId = require("../utils/resolveUserPortfolioApp");

const MAX_FEEDBACK_LENGTH = 1000;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

const digest = (value) => createHash("sha256").update(value).digest("hex");

const sendDeliveryResponse = (res, submission) => {
  const accepted = submission.deliveryStatus === "accepted";
  const failed = submission.deliveryStatus === "failed";
  return res.status(accepted ? 200 : failed ? 503 : 202).json({
    feedbackId: submission.feedbackId,
    deliveryStatus: submission.deliveryStatus,
    message: accepted
      ? "Your feedback was sent."
      : failed
        ? "Feedback delivery failed. Retry your submission."
        : "Your feedback was received and is queued for delivery.",
  });
};

const requeueFailedSubmission = async (submission) => {
  if (submission.deliveryStatus !== "failed") return submission;
  return (
    (await FeedbackSubmission.findOneAndUpdate(
      { _id: submission._id, deliveryStatus: "failed" },
      {
        $set: {
          deliveryStatus: "pending",
          deliveryAttempts: 0,
          nextDeliveryAt: null,
          deliveryLockUntil: null,
          lastDeliveryError: null,
        },
      },
      { new: true },
    )) || (await FeedbackSubmission.findById(submission._id))
  );
};

exports.createFeedback = async (req, res) => {
  const body = req.body;
  const feedback = typeof body?.feedback === "string" ? body.feedback.trim() : "";
  const idempotencyKey = req.get("Idempotency-Key");

  if (!feedback || feedback.length > MAX_FEEDBACK_LENGTH) {
    return res.status(400).json({
      message: `Feedback must be 1-${MAX_FEEDBACK_LENGTH} characters.`,
    });
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => key !== "feedback")
  ) {
    return res.status(400).json({ message: "Unsupported feedback fields." });
  }
  if (!idempotencyKey || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return res.status(400).json({
      message:
        "Idempotency-Key must be 8-128 characters using letters, numbers, '.', '_', ':' or '-'.",
    });
  }
  if (!mongoose.isValidObjectId(req.user?.userId)) {
    return res.status(401).json({ message: "Authentication required" });
  }

  const userId = new mongoose.Types.ObjectId(req.user.userId);
  const idempotencyKeyHash = digest(idempotencyKey);
  const submissionHash = digest(feedback);

  try {
    let existing = await FeedbackSubmission.findOne({
      userId,
      idempotencyKeyHash,
    });
    if (existing) {
      if (existing.submissionHash !== submissionHash) {
        return res.status(409).json({
          message: "Idempotency-Key was already used for different feedback.",
        });
      }
      existing = await requeueFailedSubmission(existing);
      return sendDeliveryResponse(res, existing);
    }

    const user = await Users.findById(userId).select(
      "firstName lastName email avatar portfolioAppId",
    );
    if (!user) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const portfolioAppId = await resolveUserPortfolioAppId(user);
    if (process.env.PORTFOLIO_APP_INTEGRATIONS_JSON && !portfolioAppId) {
      return res.status(409).json({
        code: "APP_ASSOCIATION_REQUIRED",
        message: "Your account must be assigned to an app before submitting feedback.",
      });
    }
    if (
      !portfolioAppId &&
      process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS !== "true"
    ) {
      return res.status(503).json({
        code: "APP_INTEGRATION_NOT_CONFIGURED",
        message: "App integration is not configured for feedback delivery.",
      });
    }

    const createdAt = new Date();
    const name = [user.firstName, user.lastName]
      .filter((part) => typeof part === "string")
      .map((part) => part.trim())
      .filter(Boolean)
      .join(" ");
    const newSubmission = {
      feedbackId: `feedback_${new mongoose.Types.ObjectId().toString()}`,
      userId,
      portfolioAppId,
      idempotencyKeyHash,
      submissionHash,
      feedback,
      userProfile: {
        name: name || null,
        email: typeof user.email === "string" ? user.email : null,
        avatar: typeof user.avatar?.url === "string" ? user.avatar.url : null,
      },
      deliveryStatus: "pending",
      deliveryAttempts: 0,
      nextDeliveryAt: null,
      deliveryLockUntil: null,
      createdAt,
      updatedAt: createdAt,
    };
    newSubmission.deliveryPayload =
      buildExternalFeedbackPayload(newSubmission);

    let submission;
    try {
      submission = await FeedbackSubmission.create(newSubmission);
    } catch (error) {
      if (error?.code !== 11000) throw error;
      submission = await FeedbackSubmission.findOne({
        userId,
        idempotencyKeyHash,
      });
      if (!submission || submission.submissionHash !== submissionHash) {
        return res.status(409).json({
          message: "Idempotency-Key conflicts with another feedback submission.",
        });
      }
    }

    return sendDeliveryResponse(res, submission);
  } catch (error) {
    logger.error("Feedback submission creation failed", {
      feedbackId: undefined,
      requestId: randomUUID(),
      message: error.message,
    });
    return res.status(500).json({ message: "Unable to submit feedback." });
  }
};

exports._test = { buildExternalFeedbackPayload, digest };
