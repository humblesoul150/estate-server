const crypto = require("node:crypto");
const mongoose = require("mongoose");
const CommunicationCampaign = require("../models/communicationCampaign");
const CommunicationCampaignRecipient = require("../models/communicationCampaignRecipient");
const Conversation = require("../models/converation");
const Message = require("../models/message");
const User = require("../models/user");
const logger = require("../configs/logger");
const {
  enqueueNotificationEvent,
  withNotificationTransaction,
  withSession,
} = require("../utils/notificationOutbox");
const {
  buildAudienceQuery,
  campaignSummary,
  readCommunicationStats,
  SYSTEM_SENDER_ID,
} = require("../utils/communicationCampaigns");

const MAX_MANUAL_RECIPIENTS = 500;
const ALLOWED_CHANNELS = new Set(["in_app", "push", "email"]);
const ALLOWED_AUDIENCE_FIELDS = new Set([
  "userIds",
  "verification",
  "activeOnly",
  "subscriptionStatus",
]);

const reject = (res, status, code, message) =>
  res.status(status).json({ success: false, code, message });

const normalizeActor = (body) => {
  if (
    typeof body.actorId !== "string"
    || !body.actorId.trim()
    || body.actorId.length > 128
    || (body.actorName !== undefined && (
      typeof body.actorName !== "string" || body.actorName.length > 160
    ))
  ) return null;
  return { id: body.actorId.trim(), name: body.actorName?.trim() || "" };
};

const parseAudience = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).some((key) => !ALLOWED_AUDIENCE_FIELDS.has(key))) return null;
  const verification = value.verification ?? "any";
  const activeOnly = value.activeOnly ?? false;
  const subscriptionStatus = value.subscriptionStatus ?? "any";
  const userIds = value.userIds ?? [];
  if (
    !["any", "verified", "unverified"].includes(verification)
    || typeof activeOnly !== "boolean"
    || !["any", "active", "inactive"].includes(subscriptionStatus)
    || !Array.isArray(userIds)
    || userIds.length > MAX_MANUAL_RECIPIENTS
    || userIds.some((id) => typeof id !== "string" || !mongoose.isValidObjectId(id))
  ) return null;
  const uniqueIds = [...new Set(userIds.map((id) => id.toLowerCase()))]
    .sort()
    .map((id) => new mongoose.Types.ObjectId(id));
  if (uniqueIds.length !== userIds.length) return null;
  return { userIds: uniqueIds, verification, activeOnly, subscriptionStatus };
};

const hashPayload = (payload) =>
  crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");

const parseIdempotencyKey = (req) => {
  const value = req.get("Idempotency-Key");
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
    ? value
    : null;
};

const parseAnnouncement = (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    reject(res, 400, "INVALID_PAYLOAD", "A JSON object is required.");
    return null;
  }
  const allowedFields = new Set([
    "appId",
    "title",
    "body",
    "channels",
    "audience",
    "actorId",
    "actorName",
  ]);
  if (Object.keys(body).some((key) => !allowedFields.has(key))) {
    reject(res, 400, "INVALID_PAYLOAD", "The request contains unsupported fields.");
    return null;
  }
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const message = typeof body.body === "string" ? body.body.trim() : "";
  const channels = body.channels;
  const audience = parseAudience(body.audience);
  const actor = normalizeActor(body);
  if (!title || title.length > 160 || !message || message.length > 1000) {
    reject(res, 400, "INVALID_CONTENT", "Title must be 1–160 characters and message 1–1000 characters.");
    return null;
  }
  if (
    !Array.isArray(channels)
    || !channels.length
    || channels.some((channel) => typeof channel !== "string" || !ALLOWED_CHANNELS.has(channel))
    || new Set(channels).size !== channels.length
  ) {
    reject(res, 400, "INVALID_CHANNELS", "Choose one or more supported delivery channels.");
    return null;
  }
  if (!audience || !actor) {
    reject(res, 400, "INVALID_AUDIENCE", "The audience or administrator attribution is invalid.");
    return null;
  }
  if (audience.subscriptionStatus !== "any") {
    reject(
      res,
      503,
      "SUBSCRIPTION_FILTER_UNAVAILABLE",
      "Estate Server does not currently have an active-subscription data source for audience filtering.",
    );
    return null;
  }
  return {
    title,
    body: message,
    channels: [...channels],
    audience,
    actor,
  };
};

const existingCampaign = async (appId, idempotencyKey, digest) => {
  const campaign = await CommunicationCampaign.findOne({ appId, idempotencyKey });
  if (!campaign) return null;
  if (campaign.payloadHash !== digest) {
    return { conflict: true };
  }
  return { campaign };
};

const getIntegrationCommunications = async (req, res) => {
  const rawLimit = req.query.limit;
  const limit = rawLimit === undefined ? 50 : Number(rawLimit);
  const cursor = req.query.cursor;
  if (
    (rawLimit !== undefined && (!/^\d+$/.test(String(rawLimit)) || !Number.isInteger(limit)))
    || limit < 1
    || limit > 100
    || (cursor !== undefined && !mongoose.isValidObjectId(cursor))
  ) {
    return reject(res, 400, "INVALID_PAGINATION", "The communications page request is invalid.");
  }
  const filter = { appId: req.communicationAppId };
  if (cursor) filter._id = { $lt: new mongoose.Types.ObjectId(cursor) };
  try {
    const rows = await CommunicationCampaign.find(filter)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean();
    const hasMore = rows.length > limit;
    const campaigns = rows.slice(0, limit);
    const stats = await readCommunicationStats(campaigns.map((row) => row._id));
    const summaries = campaigns.map((campaign) =>
      campaignSummary(campaign, stats.get(String(campaign._id))),
    );
    return res.status(200).json({
      success: true,
      communications: summaries,
      pagination: {
        limit,
        hasMore,
        nextCursor: hasMore ? String(campaigns[campaigns.length - 1]._id) : null,
      },
      capabilities: { activeSubscriptions: false },
    });
  } catch (error) {
    return reject(res, 500, "COMMUNICATIONS_READ_FAILED", "Unable to load communications history.");
  }
};

const createAnnouncement = async (req, res) => {
  const key = parseIdempotencyKey(req);
  if (!key) return reject(res, 400, "IDEMPOTENCY_KEY_REQUIRED", "A valid Idempotency-Key header is required.");
  const parsed = parseAnnouncement(req, res);
  if (!parsed) return;
  const payload = {
    type: "announcement",
    appId: req.communicationAppId,
    ...parsed,
  };
  const digest = hashPayload({
    ...payload,
    audience: {
      ...payload.audience,
      userIds: payload.audience.userIds.map(String),
    },
  });
  try {
    const prior = await existingCampaign(req.communicationAppId, key, digest);
    if (prior?.conflict) {
      return reject(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different content.");
    }
    if (prior?.campaign) {
      return res.status(200).json({ success: true, campaign: campaignSummary(prior.campaign) });
    }

    const query = {
      ...buildAudienceQuery(parsed.audience),
      portfolioAppId: req.communicationAppId,
    };
    const recipientCount = await User.countDocuments(query);
    if (!recipientCount) {
      return reject(res, 422, "EMPTY_AUDIENCE", "No users match the selected audience.");
    }
    const campaign = await withNotificationTransaction(async (session) => {
      const [created] = await CommunicationCampaign.create([{
        appId: req.communicationAppId,
        idempotencyKey: key,
        payloadHash: digest,
        type: "announcement",
        title: parsed.title,
        body: parsed.body,
        channels: parsed.channels,
        audience: parsed.audience,
        recipientCount,
        actorId: parsed.actor.id,
        actorName: parsed.actor.name,
      }], { session });
      await enqueueNotificationEvent(session, {
        eventKey: `communications:${String(created._id)}:batch:start`,
        type: "communications_announcement_batch",
        payload: { campaignId: String(created._id) },
      });
      return created;
    }, req.app);
    return res.status(202).json({ success: true, campaign: campaignSummary(campaign) });
  } catch (error) {
    if (error?.code === 11000) {
      const raced = await existingCampaign(req.communicationAppId, key, digest);
      if (raced?.campaign) {
        return res.status(200).json({ success: true, campaign: campaignSummary(raced.campaign) });
      }
      if (raced?.conflict) {
        return reject(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different content.");
      }
    }
    logger.error("Communications announcement creation failed", { message: error.message });
    return reject(res, 500, "ANNOUNCEMENT_CREATE_FAILED", "Unable to queue the announcement.");
  }
};

const parseDirectMessage = (req, res) => {
  const body = req.body;
  const actor = normalizeActor(body);
  const message = typeof body?.body === "string" ? body.body.trim() : "";
  if (
    !body
    || typeof body !== "object"
    || Array.isArray(body)
    || Object.keys(body).some((key) => !["appId", "userId", "body", "actorId", "actorName"].includes(key))
    || !mongoose.isValidObjectId(body.userId)
    || !message
    || message.length > 1000
    || !actor
  ) {
    reject(res, 400, "INVALID_DIRECT_MESSAGE", "Provide a recipient, administrator attribution, and a message of 1–1000 characters.");
    return null;
  }
  return { userId: String(body.userId), body: message, actor };
};

const createDirectMessage = async (req, res) => {
  const key = parseIdempotencyKey(req);
  if (!key) return reject(res, 400, "IDEMPOTENCY_KEY_REQUIRED", "A valid Idempotency-Key header is required.");
  const parsed = parseDirectMessage(req, res);
  if (!parsed) return;
  const payload = {
    type: "direct_message",
    appId: req.communicationAppId,
    userId: parsed.userId,
    body: parsed.body,
    actor: parsed.actor,
  };
  const digest = hashPayload(payload);
  try {
    const prior = await existingCampaign(req.communicationAppId, key, digest);
    if (prior?.conflict) {
      return reject(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different content.");
    }
    if (prior?.campaign) {
      return res.status(200).json({ success: true, campaign: campaignSummary(prior.campaign) });
    }

    const recipient = await User.findOne({
      _id: parsed.userId,
      portfolioAppId: req.communicationAppId,
    }).select("_id role");
    if (!recipient || recipient.role === "admin") {
      return reject(res, 404, "RECIPIENT_NOT_FOUND", "The recipient is not available.");
    }

    const campaign = await withNotificationTransaction(async (session) => {
      const [created] = await CommunicationCampaign.create([{
        appId: req.communicationAppId,
        idempotencyKey: key,
        payloadHash: digest,
        type: "direct_message",
        body: parsed.body,
        channels: ["in_app", "push"],
        audience: { userIds: [recipient._id] },
        recipientUserId: recipient._id,
        recipientCount: 1,
        actorId: parsed.actor.id,
        actorName: parsed.actor.name,
      }], { session });
      const participantKey = `admin-direct:${String(recipient._id)}`;
      let conversation = await withSession(
        Conversation.findOne({ participantKey }),
        session,
      );
      if (!conversation) {
        try {
          [conversation] = await Conversation.create([{
            type: "admin_direct",
            property: null,
            participants: [recipient._id],
            participantKey,
            unreadCount: {},
          }], { session });
        } catch (error) {
          if (error?.code !== 11000) throw error;
          conversation = await withSession(
            Conversation.findOne({ participantKey }),
            session,
          );
        }
      }

      const clientMessageId = `communication:${String(created._id)}`;
      let message = await withSession(Message.findOne({
        conversation: conversation._id,
        sender: SYSTEM_SENDER_ID,
        clientMessageId,
      }), session);
      if (!message) {
        [message] = await Message.create([{
          conversation: conversation._id,
          sender: SYSTEM_SENDER_ID,
          receiver: recipient._id,
          clientMessageId,
          text: parsed.body,
          messageType: "text",
          status: "sent",
        }], { session });
      }
      await Conversation.updateOne(
        { _id: conversation._id },
        {
          $set: {
            lastMessage: message._id,
            lastMessageAt: message.createdAt,
          },
          $inc: { [`unreadCount.${String(recipient._id)}`]: 1 },
          $pull: { archivedBy: recipient._id },
        },
        { session },
      );
      created.conversationId = conversation._id;
      created.messageId = message._id;
      created.status = "completed";
      await created.save({ session });
      await enqueueNotificationEvent(session, {
        eventKey: `message:${String(message._id)}`,
        type: "message_received",
        payload: {
          conversation: {
            type: "admin_direct",
            participants: [recipient._id],
            property: null,
          },
          message: { _id: message._id },
          senderId: String(SYSTEM_SENDER_ID),
          receiverId: String(recipient._id),
        },
      });
      return { campaign: created, conversation, message };
    }, req.app);

    const io = req.app.get("io");
    io?.to(`user:${parsed.userId}`).emit("conversation:updated", {
      conversationId: String(campaign.conversation._id),
      recipientId: parsed.userId,
    });
    io?.to(`conversation:${String(campaign.conversation._id)}`).emit(
      "message:new",
      campaign.message,
    );
    return res.status(201).json({
      success: true,
      campaign: campaignSummary(campaign.campaign),
    });
  } catch (error) {
    if (error?.code === 11000) {
      const raced = await existingCampaign(req.communicationAppId, key, digest);
      if (raced?.campaign) {
        return res.status(200).json({ success: true, campaign: campaignSummary(raced.campaign) });
      }
      if (raced?.conflict) {
        return reject(res, 409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different content.");
      }
    }
    logger.error("Communications direct-message creation failed", { message: error.message });
    return reject(res, 500, "DIRECT_MESSAGE_FAILED", "Unable to send the direct message.");
  }
};

module.exports = {
  createAnnouncement,
  createDirectMessage,
  getIntegrationCommunications,
};
