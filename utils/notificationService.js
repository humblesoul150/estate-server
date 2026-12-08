const { Resend } = require("resend");
const DeviceToken = require("../models/deviceToken");
const Notification = require("../models/notification");
const User = require("../models/user");
const logger = require("../configs/logger");
const { buildNotificationEmail } = require("./notificationTemplates");

const EVENT_PREFERENCES = Object.freeze({
  property_submitted: { admin: "adminPropertySubmissions" },
  property_approved: { landlord: "ownerPropertyStatusUpdates", propertyManager: "ownerPropertyStatusUpdates" },
  property_rejected: { landlord: "ownerPropertyStatusUpdates", propertyManager: "ownerPropertyStatusUpdates" },
  message_received: { all: "messageAndViewingUpdates" },
  support_message_received: {
    admin: "customerCareRequests",
    customer: "customerCareUpdates",
  },
  deal_for_saved_property: { all: "deals" },
  contacted_listing_updated: { all: "contactedOwnerListings" },
  property_review_received: {
    landlord: "ownerPropertyReviews",
    propertyManager: "ownerPropertyReviews",
  },
  property_saved: {
    landlord: "ownerPropertySaves",
    propertyManager: "ownerPropertySaves",
  },
  saved_property_updated: { all: "savedPropertyUpdates" },
  announcement: {},
});

const MAX_DELIVERY_ATTEMPTS = Math.max(
  1,
  Number(process.env.NOTIFICATION_MAX_DELIVERY_ATTEMPTS) || 8,
);
const RETRY_BASE_MS = Math.max(
  1000,
  Number(process.env.NOTIFICATION_RETRY_BASE_MS) || 30_000,
);
const RETRY_MAX_MS = Math.max(
  RETRY_BASE_MS,
  Number(process.env.NOTIFICATION_RETRY_MAX_MS) || 3_600_000,
);
const STALE_DELIVERY_MS = 5 * 60 * 1000;

const getPreferenceField = (role, type) => {
  const definition = EVENT_PREFERENCES[type];
  if (!definition) return null;
  return definition[role] || (role === "admin" ? definition.admin : definition.all) ||
    (role !== "admin" ? definition.customer : null) || null;
};

const isNotificationAllowed = (role, preferences, type) => {
  if (preferences?.notificationsEnabled === false) return false;
  const field = getPreferenceField(role, type);
  return !field || preferences?.[field] !== false;
};

const createChannelState = (status, reason = null) => ({
  status,
  attempts: 0,
  reason,
});

const shouldRetryAt = (attempts, now = Date.now()) =>
  new Date(
    now +
      Math.min(
        RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
        RETRY_MAX_MS,
      ),
  );

const safeErrorMessage = (error) =>
  String(error?.message || "Delivery failed").slice(0, 500);

const getResendClient = () =>
  process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

const getFromAddress = () =>
  process.env.NOTIFICATION_FROM_EMAIL || process.env.SUPPORT_EMAIL || "";

const isPushConfigured = () =>
  String(process.env.NOTIFICATION_PUSH_PROVIDER || "").toLowerCase() === "expo";

const sendEmail = async (notification, user) => {
  const resend = getResendClient();
  const from = getFromAddress();
  if (!resend || !from) return { deferred: true };
  const email = buildNotificationEmail(
    notification,
    process.env.APP_NAME || "Estate App",
  );
  if (!email) throw new Error("No email template exists for this notification.");
  const result = await resend.emails.send({
    from: `"${process.env.APP_NAME || "Estate App"}" <${from}>`,
    to: [user.email],
    subject: email.subject,
    html: email.html,
    text: email.text,
  });
  if (result?.error) throw new Error(result.error.message || "Resend rejected the email.");
  return { sent: true };
};

const sendExpoPush = async (token, notification) => {
  if (typeof fetch !== "function") {
    throw new Error("This Node.js runtime does not provide fetch for push delivery.");
  }
  const notificationData =
    notification.data &&
    typeof notification.data === "object" &&
    !Array.isArray(notification.data)
      ? notification.data
      : {};
  const response = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Accept-Encoding": "gzip, deflate",
      ...(process.env.EXPO_ACCESS_TOKEN
        ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` }
        : {}),
    },
    body: JSON.stringify({
      to: token,
      title: notification.title,
      body: notification.body,
      sound: "default",
      data: {
        ...notificationData,
        notificationId: String(notification._id),
      },
    }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`Expo push request failed with HTTP ${response.status}.`);
  }
  const ticket = Array.isArray(result?.data)
    ? result.data.length === 1 ? result.data[0] : null
    : result?.data;
  if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) {
    throw new Error("Expo returned an invalid push ticket response.");
  }
  if (ticket.status === "error") {
    const error = new Error(ticket.message || "Expo push delivery failed.");
    error.code = ticket.details?.error;
    throw error;
  }
  if (
    ticket.status !== "ok" ||
    typeof ticket.id !== "string" ||
    !ticket.id.trim()
  ) {
    throw new Error("Expo returned an invalid push ticket response.");
  }
  return { sent: true };
};

const createNotification = async ({
  recipientId,
  eventKey,
  type,
  title,
  body,
  data = {},
  app,
  channels,
}) => {
  const user = await User.findById(recipientId).select(
    "role email isVerified notificationPreferences",
  );
  if (!user || !isNotificationAllowed(user.role, user.notificationPreferences, type)) {
    return null;
  }

  const requestedChannels = new Set(channels || ["in_app", "push", "email"]);
  const isAnnouncement = type === "announcement";
  const emailConsent = isAnnouncement
    ? user.isVerified === true
      && user.notificationPreferences?.emailNotifications === true
      && user.notificationPreferences?.promotionalEmails === true
    : user.notificationPreferences?.emailNotifications !== false;
  const emailEnabled = requestedChannels.has("email")
    && emailConsent
    && Boolean(user.email);
  const tokens = await DeviceToken.find({ userId: recipientId, active: true })
    .select("_id")
    .lean();
  const notificationData = {
    recipientId,
    eventKey,
    type,
    category: getPreferenceField(user.role, type) || type,
    title: String(title).slice(0, 160),
    body: String(body).slice(0, 1000),
    data,
    delivery: {
      inApp: requestedChannels.has("in_app")
        ? { ...createChannelState("sent"), sentAt: new Date() }
        : createChannelState("skipped", "channel_not_selected"),
      email: createChannelState(
        emailEnabled ? "pending" : "skipped",
        emailEnabled
          ? null
          : !requestedChannels.has("email")
            ? "channel_not_selected"
            : isAnnouncement && user.isVerified !== true
              ? "email_verification_required"
              : isAnnouncement && (
                user.notificationPreferences?.emailNotifications !== true
                || user.notificationPreferences?.promotionalEmails !== true
              )
                ? "email_consent_required"
                : user.email
                  ? "email_preference_disabled"
                  : "email_unavailable",
      ),
      push: requestedChannels.has("push") ? {
        ...createChannelState(
          tokens.length ? "pending" : "skipped",
          tokens.length ? null : "no_registered_device",
        ),
        targets: tokens.map(({ _id }) => ({
          deviceTokenId: _id,
          status: "pending",
          attempts: 0,
          nextAttemptAt: null,
          lastAttemptAt: null,
          sentAt: null,
          lastError: null,
        })),
      } : createChannelState("skipped", "channel_not_selected"),
    },
  };

  let notification;
  try {
    notification = await Notification.create(notificationData);
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return Notification.findOne({ recipientId, eventKey });
  }

  app?.get?.("io")?.to(`user:${String(recipientId)}`).emit("notification:new", {
    notificationId: String(notification._id),
  });
  setImmediate(() => {
    deliverNotification(notification._id).catch((error) =>
      logger.error("Notification delivery worker failed", {
        notificationId: String(notification._id),
        message: error.message,
      }),
    );
  });
  return notification;
};

const createNotifications = async (recipientIds, notification) => {
  const uniqueIds = [...new Set((recipientIds || []).filter(Boolean).map(String))];
  return Promise.all(
    uniqueIds.map((recipientId) =>
      createNotification({ ...notification, recipientId }),
    ),
  );
};

const claimEmailDelivery = (notificationId, now) =>
  Notification.findOneAndUpdate(
    {
      _id: notificationId,
      "delivery.email.attempts": { $lt: MAX_DELIVERY_ATTEMPTS },
      $or: [
        {
          "delivery.email.status": "pending",
        },
        {
          "delivery.email.status": "failed",
          "delivery.email.nextAttemptAt": { $lte: now },
        },
        {
          "delivery.email.status": "sending",
          "delivery.email.lastAttemptAt": { $lte: new Date(now - STALE_DELIVERY_MS) },
        },
      ],
    },
    {
      $set: {
        "delivery.email.status": "sending",
        "delivery.email.lastAttemptAt": now,
        "delivery.email.nextAttemptAt": null,
      },
      $inc: { "delivery.email.attempts": 1 },
    },
    { new: true },
  );

const deliverEmail = async (notificationId) => {
  if (!getResendClient() || !getFromAddress()) return;
  const now = new Date();
  const notification = await claimEmailDelivery(notificationId, now);
  if (!notification) return;
  const user = await User.findById(notification.recipientId).select(
    "email role isVerified notificationPreferences",
  );
  const announcementConsentIsValid = notification.type !== "announcement" || (
    user?.isVerified === true
    && user.notificationPreferences?.emailNotifications === true
    && user.notificationPreferences?.promotionalEmails === true
  );
  if (
    !user?.email ||
    !announcementConsentIsValid ||
    !isNotificationAllowed(
      user.role,
      user.notificationPreferences,
      notification.type,
    ) ||
    user.notificationPreferences?.emailNotifications === false
  ) {
    await Notification.updateOne(
      { _id: notificationId, "delivery.email.status": "sending" },
      {
        $set: {
          "delivery.email.status": "skipped",
          "delivery.email.reason": !user?.email
            ? "email_unavailable"
            : notification.type === "announcement" && user?.isVerified !== true
              ? "email_verification_required"
              : notification.type === "announcement" && !announcementConsentIsValid
                ? "email_consent_required"
                : "preferences_disabled",
        },
      },
    );
    return;
  }

  try {
    await sendEmail(notification, user);
    await Notification.updateOne(
      { _id: notificationId, "delivery.email.status": "sending" },
      {
        $set: {
          "delivery.email.status": "sent",
          "delivery.email.sentAt": new Date(),
          "delivery.email.lastError": null,
          "delivery.email.reason": null,
        },
      },
    );
  } catch (error) {
    const attempts = notification.delivery.email.attempts;
    await Notification.updateOne(
      { _id: notificationId, "delivery.email.status": "sending" },
      {
        $set: {
          "delivery.email.status": "failed",
          "delivery.email.lastError": safeErrorMessage(error),
          "delivery.email.nextAttemptAt":
            attempts < MAX_DELIVERY_ATTEMPTS ? shouldRetryAt(attempts) : null,
        },
      },
    );
  }
};

const targetIsDue = (target, now) =>
  (["pending", "failed"].includes(target.status) &&
    target.attempts < MAX_DELIVERY_ATTEMPTS &&
    (!target.nextAttemptAt || target.nextAttemptAt <= now)) ||
  (target.status === "sending" &&
    target.lastAttemptAt &&
    target.lastAttemptAt <= new Date(now.getTime() - STALE_DELIVERY_MS) &&
    target.attempts < MAX_DELIVERY_ATTEMPTS);

const claimPushDelivery = (notificationId, now) =>
  Notification.findOneAndUpdate(
    {
      _id: notificationId,
      "delivery.push.attempts": { $lt: MAX_DELIVERY_ATTEMPTS },
      $or: [
        {
          "delivery.push.status": "pending",
        },
        {
          "delivery.push.status": "failed",
          "delivery.push.nextAttemptAt": { $lte: now },
        },
        {
          "delivery.push.status": "sending",
          "delivery.push.lastAttemptAt": { $lte: new Date(now - STALE_DELIVERY_MS) },
        },
      ],
    },
    {
      $set: {
        "delivery.push.status": "sending",
        "delivery.push.lastAttemptAt": now,
        "delivery.push.nextAttemptAt": null,
      },
      $inc: { "delivery.push.attempts": 1 },
    },
    { new: true },
  );

const deliverPush = async (notificationId) => {
  if (!isPushConfigured()) return;
  const current = await Notification.findById(notificationId).select(
    "recipientId type",
  );
  if (!current) return;
  const recipient = await User.findById(current.recipientId).select(
    "role notificationPreferences",
  );
  if (
    !recipient ||
    !isNotificationAllowed(
      recipient.role,
      recipient.notificationPreferences,
      current.type,
    )
  ) {
    await Notification.updateOne(
      { _id: notificationId, "delivery.push.status": { $in: ["pending", "failed"] } },
      {
        $set: {
          "delivery.push.status": "skipped",
          "delivery.push.reason": "preferences_disabled",
          "delivery.push.nextAttemptAt": null,
        },
      },
    );
    return;
  }
  const now = new Date();
  const notification = await claimPushDelivery(notificationId, now);
  if (!notification) return;

  for (const target of notification.delivery.push.targets || []) {
    const targetNow = new Date();
    if (!targetIsDue(target, targetNow)) continue;
    target.status = "sending";
    target.lastAttemptAt = targetNow;
    target.attempts += 1;
    target.nextAttemptAt = null;
    await notification.save();
    try {
      const deviceToken = await DeviceToken.findOne({
        _id: target.deviceTokenId,
        userId: notification.recipientId,
        active: true,
      }).select("token");
      if (!deviceToken) {
        target.status = "skipped";
        target.lastError = null;
        await notification.save();
        continue;
      }
      await sendExpoPush(deviceToken.token, notification);
      target.status = "sent";
      target.sentAt = new Date();
      target.lastError = null;
      await DeviceToken.updateOne(
        { _id: target.deviceTokenId, userId: notification.recipientId },
        { $set: { lastSeenAt: new Date() } },
      );
    } catch (error) {
      if (error.code === "DeviceNotRegistered") {
        target.status = "skipped";
        target.lastError = null;
        await DeviceToken.updateOne(
          { _id: target.deviceTokenId, userId: notification.recipientId },
          { $set: { active: false } },
        );
      } else {
        target.status = "failed";
        target.lastError = safeErrorMessage(error);
        target.nextAttemptAt =
          target.attempts < MAX_DELIVERY_ATTEMPTS
            ? shouldRetryAt(target.attempts)
            : null;
      }
    }
    await notification.save();
  }

  const targets = notification.delivery.push.targets || [];
  const dueOrRetryable = targets.filter(
    (target) =>
      target.status === "sending" ||
      (target.status === "failed" && target.attempts < MAX_DELIVERY_ATTEMPTS),
  );
  const hasSentTarget = targets.some((target) => target.status === "sent");
  if (dueOrRetryable.length) {
    notification.delivery.push.status = "failed";
    const nextTarget = dueOrRetryable
      .map((target) => target.nextAttemptAt)
      .filter(Boolean)
      .sort((left, right) => left - right)[0];
    notification.delivery.push.nextAttemptAt = nextTarget || shouldRetryAt(1);
  } else {
    const hasFailedTarget = targets.some((target) => target.status === "failed");
    notification.delivery.push.status = hasSentTarget
      ? "sent"
      : hasFailedTarget
        ? "failed"
        : "skipped";
    notification.delivery.push.sentAt = hasSentTarget ? new Date() : null;
    notification.delivery.push.reason = hasSentTarget
      ? null
      : hasFailedTarget
        ? "push_delivery_failed"
        : "push_tokens_unavailable";
    notification.delivery.push.nextAttemptAt = null;
  }
  await notification.save();
};

const deliverNotification = async (notificationId) => {
  await Promise.all([
    deliverEmail(notificationId),
    deliverPush(notificationId),
  ]);
};

const processPendingNotifications = async (batchSize = 100) => {
  const dueAt = new Date();
  const pending = await Notification.find({
    $or: [
      {
        "delivery.email.status": "pending",
        "delivery.email.attempts": { $lt: MAX_DELIVERY_ATTEMPTS },
      },
      {
        "delivery.email.status": "failed",
        "delivery.email.attempts": { $lt: MAX_DELIVERY_ATTEMPTS },
        "delivery.email.nextAttemptAt": { $lte: dueAt },
      },
      {
        "delivery.email.status": "sending",
        "delivery.email.attempts": { $lt: MAX_DELIVERY_ATTEMPTS },
        "delivery.email.lastAttemptAt": {
          $lte: new Date(dueAt.getTime() - STALE_DELIVERY_MS),
        },
      },
      {
        "delivery.push.status": "pending",
        "delivery.push.attempts": { $lt: MAX_DELIVERY_ATTEMPTS },
      },
      {
        "delivery.push.status": "failed",
        "delivery.push.attempts": { $lt: MAX_DELIVERY_ATTEMPTS },
        "delivery.push.nextAttemptAt": { $lte: dueAt },
      },
      {
        "delivery.push.status": "sending",
        "delivery.push.attempts": { $lt: MAX_DELIVERY_ATTEMPTS },
        "delivery.push.lastAttemptAt": {
          $lte: new Date(dueAt.getTime() - STALE_DELIVERY_MS),
        },
      },
    ],
  })
    .sort({ createdAt: 1 })
    .limit(Math.min(Math.max(Number(batchSize) || 100, 1), 500))
    .select("_id")
    .lean();
  await Promise.all(pending.map(({ _id }) => deliverNotification(_id)));
  return pending.length;
};

const startNotificationWorker = () => {
  const intervalMs = Math.max(
    1000,
    Number(process.env.NOTIFICATION_WORKER_INTERVAL_MS) || 30_000,
  );
  const timer = setInterval(() => {
    processPendingNotifications().catch((error) =>
      logger.error("Notification retry scan failed", { message: error.message }),
    );
  }, intervalMs);
  timer.unref?.();
  return timer;
};

module.exports = {
  EVENT_PREFERENCES,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  createNotification,
  createNotifications,
  deliverNotification,
  getPreferenceField,
  isNotificationAllowed,
  processPendingNotifications,
  shouldRetryAt,
  startNotificationWorker,
  _test: { sendExpoPush },
};
