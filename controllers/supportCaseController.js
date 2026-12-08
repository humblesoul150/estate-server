const { createHash, randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const mongoose = require("mongoose");
const Users = require("../models/user");
const SupportCase = require("../models/supportCase");
const cloudinary = require("../configs/cloudinary");
const logger = require("../configs/logger");
const {
  enqueueNotificationEvent,
  withNotificationTransaction,
} = require("../utils/notificationOutbox");
const buildExternalSupportPayload = require("../utils/supportCasePayload");
const resolveUserPortfolioAppId = require("../utils/resolveUserPortfolioApp");

const MAX_SUBJECT_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 4000;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;
const CASE_STATUSES = ["Open", "In progress", "Resolved"];
const CASE_PRIORITIES = ["low", "medium", "high", "urgent"];

const digest = (value) =>
  createHash("sha256").update(value).digest("hex");

const validIsoDate = (value) =>
  typeof value === "string" &&
  Number.isFinite(Date.parse(value)) &&
  /^\d{4}-\d{2}-\d{2}T/.test(value);

const getSubmissionHash = (subject, description, files) =>
  digest(
    JSON.stringify({
      subject,
      description,
      files: files.map((file) => ({
        name: file.originalname,
        mimeType: file.mimetype,
        hash: digest(file.buffer),
      })),
    }),
  );

const uploadSupportAttachment = (file) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: "estate/support-cases", resource_type: "image" },
      (error, result) => {
        if (error) return reject(error);
        if (!result?.secure_url || !result?.public_id) {
          return reject(new Error("Image storage returned an invalid result."));
        }
        return resolve({
          url: result.secure_url,
          publicId: result.public_id,
        });
      },
    );
    Readable.from(file.buffer).pipe(stream);
  });

const deleteSupportAttachments = async (attachments) => {
  await Promise.all(
    attachments.map(async (attachment) => {
      try {
        await cloudinary.uploader.destroy(attachment.publicId, {
          resource_type: "image",
        });
      } catch (error) {
        logger.error("Unable to clean up support attachment", {
          message: error.message,
        });
      }
    }),
  );
};

const sendDeliveryResponse = (res, supportCase) => {
  const accepted = supportCase.deliveryStatus === "accepted";
  const failed = supportCase.deliveryStatus === "failed";
  return res.status(accepted ? 200 : failed ? 503 : 202).json({
    caseId: supportCase.caseId,
    deliveryStatus: supportCase.deliveryStatus,
    message: accepted
      ? supportCase.externalResponseMessage || "Support case submitted."
      : failed
        ? "Support delivery failed. Retry delivery from your support request."
        : "Your request was received and is being sent to support.",
    externalCaseId: supportCase.externalCaseId,
    priority: supportCase.priority,
  });
};

exports.createSupportCase = async (req, res) => {
  const subject =
    typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
  const description =
    typeof req.body?.description === "string"
      ? req.body.description.trim()
      : "";
  const files = Array.isArray(req.files) ? req.files : [];
  const idempotencyKey = req.get("Idempotency-Key");

  if (
    !subject ||
    subject.length > MAX_SUBJECT_LENGTH ||
    !description ||
    description.length > MAX_DESCRIPTION_LENGTH
  ) {
    return res.status(400).json({
      message: `Subject must be 1-${MAX_SUBJECT_LENGTH} characters and description 1-${MAX_DESCRIPTION_LENGTH} characters.`,
    });
  }
  if (!idempotencyKey || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return res.status(400).json({
      message:
        "Idempotency-Key must be 8-128 characters using letters, numbers, '.', '_', ':' or '-'.",
    });
  }
  if (Object.keys(req.body || {}).some((key) => !["subject", "description"].includes(key))) {
    return res.status(400).json({ message: "Unsupported support case fields." });
  }
  if (!mongoose.isValidObjectId(req.user?.userId)) {
    return res.status(401).json({ message: "Authentication required" });
  }

  const userId = new mongoose.Types.ObjectId(req.user.userId);
  const idempotencyKeyHash = digest(idempotencyKey);
  const submissionHash = getSubmissionHash(subject, description, files);
  let supportCase;
  let uploadedAttachments = [];
  try {
    supportCase = await SupportCase.findOne({
      userId,
      idempotencyKeyHash,
    });
    if (supportCase && supportCase.submissionHash !== submissionHash) {
      return res.status(409).json({
        message: "Idempotency-Key was already used for a different request.",
      });
    }
    if (supportCase) {
      if (supportCase.deliveryStatus === "failed") {
        supportCase = await SupportCase.findOneAndUpdate(
          { _id: supportCase._id, deliveryStatus: "failed" },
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
        ) || supportCase;
      }
      return sendDeliveryResponse(res, supportCase);
    }

    const user = await Users.findById(userId).select(
      "firstName lastName email phoneNumber gender avatar portfolioAppId",
    );
    if (!user) {
      return res.status(401).json({ message: "Authentication required" });
    }
    const portfolioAppId = await resolveUserPortfolioAppId(user);
    if (process.env.PORTFOLIO_APP_INTEGRATIONS_JSON && !portfolioAppId) {
      return res.status(409).json({
        code: "APP_ASSOCIATION_REQUIRED",
        message: "Your account must be assigned to an app before contacting support.",
      });
    }
    if (
      !portfolioAppId &&
      process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS !== "true"
    ) {
      return res.status(503).json({
        code: "APP_INTEGRATION_NOT_CONFIGURED",
        message: "App integration is not configured for support delivery.",
      });
    }

    for (const file of files) {
      uploadedAttachments.push(await uploadSupportAttachment(file));
    }

    const createdAt = new Date();
    const caseId = `case_${new mongoose.Types.ObjectId().toString()}`;
    const messageId = `message_${new mongoose.Types.ObjectId().toString()}`;
    const userSnapshot = {
      id: String(user._id),
      firstName: user.firstName ?? null,
      lastName: user.lastName ?? null,
      email: user.email ?? null,
      phoneNumber: user.phoneNumber ?? null,
      gender: user.gender ?? null,
      avatar: user.avatar?.url ?? null,
    };

    const newCase = {
      caseId,
      userId,
      portfolioAppId,
      idempotencyKeyHash,
      submissionHash,
      subject,
      priority: "medium",
      user: userSnapshot,
      assignee: null,
      messages: [
        {
          id: messageId,
          sender: "user",
          body: description,
          createdAt,
        },
      ],
      attachments: uploadedAttachments.map(({ url }) => url),
      deliveryStatus: "pending",
      deliveryAttempts: 0,
      nextDeliveryAt: null,
      deliveryLockUntil: null,
      createdAt,
      updatedAt: createdAt,
    };
    try {
      supportCase = await SupportCase.create({
        ...newCase,
        deliveryPayload: buildExternalSupportPayload(newCase),
      });
      uploadedAttachments = [];
    } catch (error) {
      if (error?.code !== 11000) throw error;
      await deleteSupportAttachments(uploadedAttachments);
      uploadedAttachments = [];
      supportCase = await SupportCase.findOne({ userId, idempotencyKeyHash });
      if (!supportCase || supportCase.submissionHash !== submissionHash) {
        return res.status(409).json({
          message: "Idempotency-Key conflicts with another request.",
        });
      }
      return sendDeliveryResponse(res, supportCase);
    }

    return sendDeliveryResponse(res, supportCase);
  } catch (error) {
    if (uploadedAttachments.length && !supportCase) {
      await deleteSupportAttachments(uploadedAttachments);
    }
    logger.error("Support case creation failed", {
      caseId: supportCase?.caseId,
      requestId: randomUUID(),
      message: error.message,
    });
    return res.status(500).json({ message: "Unable to create support case." });
  }
};

const serializeCustomerSupportCase = (supportCase) => ({
  caseId: supportCase.caseId,
  externalCaseId: supportCase.externalCaseId,
  subject: supportCase.subject,
  priority: supportCase.priority,
  status: supportCase.status,
  deliveryStatus: supportCase.deliveryStatus,
  deliveryError: supportCase.deliveryStatus === "failed"
    ? "delivery_failed"
    : null,
  messages: supportCase.messages.map((message) => ({
    id: message.id,
    sender: message.sender,
    body: message.body,
    createdAt: message.createdAt,
  })),
  attachments: supportCase.attachments,
  createdAt: supportCase.createdAt,
  updatedAt: supportCase.updatedAt,
});

exports.listCustomerSupportCases = async (req, res) => {
  const userId = req.user.userId;
  const supportCases = await SupportCase.find({ userId })
    .sort({ updatedAt: -1 })
    .limit(50)
    .lean();
  return res.status(200).json({
    cases: supportCases.map(serializeCustomerSupportCase),
  });
};

exports.getCustomerSupportCase = async (req, res) => {
  const supportCase = await SupportCase.findOne({
    caseId: req.params.caseId,
    userId: req.user.userId,
  }).lean();
  if (!supportCase) {
    return res.status(404).json({ message: "Support case was not found." });
  }
  return res.status(200).json({
    supportCase: serializeCustomerSupportCase(supportCase),
  });
};

exports.retryCustomerSupportCaseDelivery = async (req, res) => {
  let supportCase = await SupportCase.findOne({
    caseId: req.params.caseId,
    userId: req.user.userId,
  });
  if (!supportCase) {
    return res.status(404).json({ message: "Support case was not found." });
  }
  if (supportCase.deliveryStatus === "accepted") {
    return sendDeliveryResponse(res, supportCase);
  }
  if (supportCase.deliveryStatus === "failed") {
    const retried = await SupportCase.findOneAndUpdate(
      {
        _id: supportCase._id,
        userId: req.user.userId,
        deliveryStatus: "failed",
      },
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
    );
    supportCase = retried || await SupportCase.findById(supportCase._id);
  }
  return sendDeliveryResponse(res, supportCase);
};

exports.applyExternalSupportCaseAction = async (req, res) => {
  const { caseId } = req.params;
  const actionId = req.get("Idempotency-Key");
  const body = req.body;
  if (
    typeof actionId !== "string" ||
    !IDEMPOTENCY_KEY_PATTERN.test(actionId) ||
    !body ||
    body.actionId !== actionId ||
    body.caseId !== caseId
  ) {
    return res.status(400).json({ message: "A matching action ID and case ID are required." });
  }

  const supportCase = await SupportCase.findOne({ caseId });
  if (!supportCase) {
    return res.status(404).json({ message: "Support case was not found." });
  }
  if (
    !req.appIntegration?.legacy &&
    String(supportCase.portfolioAppId || "") !==
      String(req.appIntegration?.portfolioAppId || "")
  ) {
    return res.status(404).json({ message: "Support case was not found." });
  }
  if (supportCase.appliedExternalActions.includes(actionId)) {
    return res.status(200).json({ success: true, actionId, applied: true });
  }

  if (body.action === "case.updated") {
    const changes = body.changes;
    const allowed = ["status", "priority", "assignee"];
    if (
      !changes ||
      typeof changes !== "object" ||
      Array.isArray(changes) ||
      !Object.keys(changes).length ||
      Object.keys(changes).some((key) => !allowed.includes(key))
    ) {
      return res.status(400).json({ message: "Support case changes are invalid." });
    }

    const update = {};
    if (Object.prototype.hasOwnProperty.call(changes, "status")) {
      if (!CASE_STATUSES.includes(changes.status)) {
        return res.status(400).json({ message: "Support case status is invalid." });
      }
      update.status = changes.status;
    }
    if (Object.prototype.hasOwnProperty.call(changes, "priority")) {
      if (typeof changes.priority !== "string" ||
          !CASE_PRIORITIES.includes(changes.priority.toLowerCase())) {
        return res.status(400).json({ message: "Support case priority is invalid." });
      }
      update.priority = changes.priority.toLowerCase();
    }
    if (Object.prototype.hasOwnProperty.call(changes, "assignee")) {
      const assignee = changes.assignee;
      if (
        !(assignee === null) &&
        !(typeof assignee === "string" && assignee.length <= 128) &&
        !(
          assignee &&
          typeof assignee === "object" &&
          !Array.isArray(assignee) &&
          typeof assignee.id === "string" &&
          assignee.id.length <= 128 &&
          typeof assignee.name === "string" &&
          assignee.name.length <= 160
        )
      ) {
        return res.status(400).json({ message: "Support case assignee is invalid." });
      }
      update.assignee = assignee;
    }

    const result = await SupportCase.updateOne(
      { _id: supportCase._id, appliedExternalActions: { $ne: actionId } },
      {
        $set: update,
        $addToSet: { appliedExternalActions: actionId },
      },
    );
    if (result.modifiedCount !== 1) {
      const current = await SupportCase.findById(supportCase._id).select("appliedExternalActions");
      if (!current?.appliedExternalActions.includes(actionId)) {
        return res.status(409).json({ message: "Support case update could not be applied safely." });
      }
    }
    return res.status(200).json({ success: true, actionId, applied: true });
  }

  if (body.action === "message.created") {
    const message = body.message;
    if (
      !message ||
      typeof message !== "object" ||
      Array.isArray(message) ||
      Object.keys(message).some((key) => !["id", "sender", "body", "createdAt"].includes(key)) ||
      message.id !== actionId ||
      message.sender !== "support" ||
      typeof message.body !== "string" ||
      !message.body.trim() ||
      message.body.length > MAX_DESCRIPTION_LENGTH ||
      !validIsoDate(message.createdAt)
    ) {
      return res.status(400).json({ message: "Support case reply is invalid." });
    }

    try {
      await withNotificationTransaction(async (session) => {
        const current = await SupportCase.findOne({
          _id: supportCase._id,
          appliedExternalActions: { $ne: actionId },
        }).session(session);
        if (!current) {
          const existing = await SupportCase.findById(supportCase._id)
            .select("appliedExternalActions")
            .session(session);
          if (existing?.appliedExternalActions.includes(actionId)) return;
          throw new Error("Support case changed before reply could be applied.");
        }

        await SupportCase.updateOne(
          { _id: supportCase._id, appliedExternalActions: { $ne: actionId } },
          {
            $push: {
              messages: {
                id: message.id,
                sender: "support",
                body: message.body.trim(),
                createdAt: new Date(message.createdAt),
              },
            },
            $addToSet: { appliedExternalActions: actionId },
            $set: { status: "In progress" },
          },
          { session },
        );
        await enqueueNotificationEvent(session, {
          eventKey: `support-case-reply:${actionId}`,
          type: "support_case_reply",
          payload: {
            userId: String(current.userId),
            caseId,
            messageId: message.id,
          },
        });
      }, req.app);
      return res.status(200).json({ success: true, actionId, applied: true });
    } catch (error) {
      return res.status(503).json({
        message: "Support reply was not confirmed. Retry using the same Idempotency-Key.",
      });
    }
  }

  return res.status(400).json({ message: "Support case action is not supported." });
};

exports._test = {
  buildExternalSupportPayload,
  getSubmissionHash,
  serializeCustomerSupportCase,
};
