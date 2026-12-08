const mongoose = require("mongoose");
const CommunicationCampaign = require("../models/communicationCampaign");
const CommunicationCampaignRecipient = require("../models/communicationCampaignRecipient");
const Notification = require("../models/notification");
const User = require("../models/user");
const {
  enqueueNotificationEvent,
  withNotificationTransaction,
} = require("./notificationOutbox");
const { createNotification } = require("./notificationService");

const CAMPAIGN_BATCH_SIZE = 100;
const SYSTEM_SENDER_ID = new mongoose.Types.ObjectId("ffffffffffffffffffffffff");

const buildAudienceQuery = (audience, lastUserId = null) => {
  const query = { role: { $ne: "admin" } };
  if (audience.userIds.length) query._id = { $in: audience.userIds };
  if (audience.verification === "verified") query.isVerified = true;
  if (audience.verification === "unverified") query.isVerified = { $ne: true };
  if (audience.activeOnly) query["isBanned.status"] = { $ne: true };
  if (lastUserId) {
    query._id = {
      ...(query._id || {}),
      $gt: lastUserId,
    };
  }
  return query;
};

const notificationDelivery = (notification) => ({
  inApp: notification?.delivery?.inApp?.status || "skipped",
  email: notification?.delivery?.email?.status || "skipped",
  push: notification?.delivery?.push?.status || "skipped",
});

const processAnnouncementBatch = async (campaignId, app) => {
  const campaign = await CommunicationCampaign.findById(campaignId);
  if (!campaign || campaign.status === "completed") return;
  if (campaign.audience.subscriptionStatus !== "any") {
    throw new Error("Active subscription data is unavailable for this audience.");
  }
  await CommunicationCampaign.updateOne(
    { _id: campaign._id, status: { $ne: "completed" } },
    { $set: { status: "processing", lastError: null } },
  );

  const users = await User.find(
    buildAudienceQuery(campaign.audience, campaign.lastUserId),
  )
    .select("_id")
    .sort({ _id: 1 })
    .limit(CAMPAIGN_BATCH_SIZE + 1)
    .lean();
  const hasMore = users.length > CAMPAIGN_BATCH_SIZE;
  const batch = users.slice(0, CAMPAIGN_BATCH_SIZE);

  for (const user of batch) {
    const recipientId = String(user._id);
    const notification = await createNotification({
      recipientId,
      eventKey: `announcement:${String(campaign._id)}:${recipientId}`,
      type: "announcement",
      title: campaign.title,
      body: campaign.body,
      data: {
        campaignId: String(campaign._id),
        screen: "notifications",
      },
      channels: campaign.channels,
      app,
    });

    await CommunicationCampaignRecipient.updateOne(
      { campaignId: campaign._id, userId: user._id },
      {
        $set: notification
          ? {
            notificationId: notification._id,
            status: "queued",
            skipReason: null,
            delivery: notificationDelivery(notification),
          }
          : {
            notificationId: null,
            status: "skipped",
            skipReason: "notification_preferences_disabled",
            delivery: { inApp: "skipped", email: "skipped", push: "skipped" },
          },
      },
      { upsert: true },
    );
  }

  const lastUserId = batch.length ? batch[batch.length - 1]._id : campaign.lastUserId;
  await withNotificationTransaction(async (session) => {
    const processedCount = await CommunicationCampaignRecipient.countDocuments({
      campaignId: campaign._id,
    }).session(session);
    await CommunicationCampaign.updateOne(
      { _id: campaign._id },
      {
        $set: {
          lastUserId: lastUserId || null,
          status: hasMore ? "processing" : "completed",
          recipientCount: Math.max(campaign.recipientCount, processedCount),
          lastError: null,
        },
      },
      { session },
    );
    if (hasMore && lastUserId) {
      await enqueueNotificationEvent(session, {
        eventKey: `communications:${String(campaign._id)}:batch:${String(lastUserId)}`,
        type: "communications_announcement_batch",
        payload: { campaignId: String(campaign._id) },
      });
    }
  }, app);
};

const readCommunicationStats = async (campaignIds) => {
  if (!campaignIds.length) return new Map();
  const rows = await CommunicationCampaignRecipient.aggregate([
    { $match: { campaignId: { $in: campaignIds } } },
    {
      $lookup: {
        from: Notification.collection.name,
        localField: "notificationId",
        foreignField: "_id",
        as: "notification",
      },
    },
    {
      $set: {
        currentDelivery: { $arrayElemAt: ["$notification.delivery", 0] },
      },
    },
    {
      $set: {
        effectiveDelivery: {
          inApp: { $ifNull: ["$currentDelivery.inApp.status", "$delivery.inApp"] },
          email: { $ifNull: ["$currentDelivery.email.status", "$delivery.email"] },
          push: { $ifNull: ["$currentDelivery.push.status", "$delivery.push"] },
        },
      },
    },
    {
      $group: {
        _id: "$campaignId",
        processed: { $sum: 1 },
        inAppSent: { $sum: { $cond: [{ $eq: ["$effectiveDelivery.inApp", "sent"] }, 1, 0] } },
        inAppSkipped: { $sum: { $cond: [{ $eq: ["$effectiveDelivery.inApp", "skipped"] }, 1, 0] } },
        emailQueued: { $sum: { $cond: [{ $eq: ["$effectiveDelivery.email", "pending"] }, 1, 0] } },
        emailSent: { $sum: { $cond: [{ $eq: ["$effectiveDelivery.email", "sent"] }, 1, 0] } },
        emailSkipped: { $sum: { $cond: [{ $eq: ["$effectiveDelivery.email", "skipped"] }, 1, 0] } },
        pushQueued: { $sum: { $cond: [{ $eq: ["$effectiveDelivery.push", "pending"] }, 1, 0] } },
        pushSent: { $sum: { $cond: [{ $eq: ["$effectiveDelivery.push", "sent"] }, 1, 0] } },
        pushSkipped: { $sum: { $cond: [{ $eq: ["$effectiveDelivery.push", "skipped"] }, 1, 0] } },
      },
    },
  ]);
  return new Map(rows.map((row) => [String(row._id), row]));
};

const campaignSummary = (campaign, stats = {}) => ({
  id: String(campaign._id),
  type: campaign.type,
  title: campaign.title,
  body: campaign.body,
  channels: campaign.channels,
  status: campaign.status,
  recipientCount: campaign.recipientCount,
  processedCount: stats.processed || 0,
  outcomes: {
    in_app: { sent: stats.inAppSent || 0, skipped: stats.inAppSkipped || 0 },
    email: {
      queued: stats.emailQueued || 0,
      sent: stats.emailSent || 0,
      skipped: stats.emailSkipped || 0,
    },
    push: {
      queued: stats.pushQueued || 0,
      sent: stats.pushSent || 0,
      skipped: stats.pushSkipped || 0,
    },
  },
  recipientUserId: campaign.recipientUserId
    ? String(campaign.recipientUserId)
    : null,
  conversationId: campaign.conversationId ? String(campaign.conversationId) : null,
  messageId: campaign.messageId ? String(campaign.messageId) : null,
  lastError: campaign.lastError,
  createdAt: campaign.createdAt,
  updatedAt: campaign.updatedAt,
});

module.exports = {
  CAMPAIGN_BATCH_SIZE,
  SYSTEM_SENDER_ID,
  buildAudienceQuery,
  campaignSummary,
  processAnnouncementBatch,
  readCommunicationStats,
};
