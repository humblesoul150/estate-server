const mongoose = require("mongoose");
const { createHash, randomBytes } = require("node:crypto");
const DeviceToken = require("../models/deviceToken");
const Notification = require("../models/notification");

const serializeDeliveryChannel = (channel = {}) => ({
  status: channel.status || "skipped",
  attempts: Number(channel.attempts || 0),
  sentAt: channel.sentAt || null,
  reason: channel.reason || null,
});

const serializeNotification = (notification) => ({
  id: String(notification._id),
  _id: String(notification._id),
  type: notification.type,
  category: notification.category,
  title: notification.title,
  body: notification.body,
  data: notification.data || {},
  createdAt: notification.createdAt,
  readAt: notification.readAt || null,
  delivery: {
    inApp: serializeDeliveryChannel(notification.delivery?.inApp),
    email: serializeDeliveryChannel(notification.delivery?.email),
    push: serializeDeliveryChannel(notification.delivery?.push),
  },
});

const createCleanupCredential = () => randomBytes(32).toString("base64url");
const hashCleanupCredential = (credential) =>
  createHash("sha256").update(credential).digest("hex");

exports.listNotifications = async (req, res) => {
  const limitValue = req.query.limit === undefined ? 50 : Number(req.query.limit);
  if (!Number.isInteger(limitValue) || limitValue < 1 || limitValue > 100) {
    return res.status(400).json({ message: "limit must be between 1 and 100." });
  }
  if (
    req.query.unreadOnly !== undefined &&
    !["true", "false"].includes(req.query.unreadOnly)
  ) {
    return res.status(400).json({ message: "unreadOnly must be true or false." });
  }

  const recipientId = req.user.userId;
  const filter = { recipientId };
  if (req.query.unreadOnly === "true") filter.readAt = null;
  try {
    if (req.query.before) {
      if (!mongoose.isValidObjectId(req.query.before)) {
        return res.status(400).json({ message: "Invalid notification cursor." });
      }
      const cursor = await Notification.findOne({
        _id: req.query.before,
        recipientId,
      }).select("createdAt _id").lean();
      if (!cursor) {
        return res.status(400).json({ message: "Notification cursor was not found." });
      }
      filter.$or = [
        { createdAt: { $lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, _id: { $lt: cursor._id } },
      ];
    }

    const [results, unreadCount] = await Promise.all([
      Notification.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limitValue + 1)
        .lean(),
      Notification.countDocuments({ recipientId, readAt: null }),
    ]);
    const hasMore = results.length > limitValue;
    const notifications = results.slice(0, limitValue);
    return res.status(200).json({
      notifications: notifications.map(serializeNotification),
      nextCursor: hasMore
        ? String(notifications[notifications.length - 1]._id)
        : null,
      unreadCount,
    });
  } catch (error) {
    return res.status(500).json({ message: "Unable to load notifications." });
  }
};

exports.getUnreadCount = async (req, res) => {
  try {
    const unreadCount = await Notification.countDocuments({
      recipientId: req.user.userId,
      readAt: null,
    });
    return res.status(200).json({ unreadCount });
  } catch {
    return res.status(500).json({ message: "Unable to load unread notifications." });
  }
};

exports.markNotificationRead = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.notificationId)) {
    return res.status(400).json({ message: "Invalid notification id." });
  }
  try {
    let notification = await Notification.findOneAndUpdate(
      {
        _id: req.params.notificationId,
        recipientId: req.user.userId,
        readAt: null,
      },
      { $set: { readAt: new Date() } },
      { new: true },
    );
    if (!notification) {
      notification = await Notification.findOne({
        _id: req.params.notificationId,
        recipientId: req.user.userId,
      });
    }
    if (!notification) {
      return res.status(404).json({ message: "Notification not found." });
    }
    return res.status(200).json({
      notification: serializeNotification(notification),
    });
  } catch {
    return res.status(500).json({ message: "Unable to mark notification as read." });
  }
};

exports.markAllNotificationsRead = async (req, res) => {
  try {
    const result = await Notification.updateMany(
      { recipientId: req.user.userId, readAt: null },
      { $set: { readAt: new Date() } },
    );
    return res.status(200).json({ updatedCount: result.modifiedCount || 0 });
  } catch {
    return res.status(500).json({ message: "Unable to mark notifications as read." });
  }
};

exports.registerDeviceToken = async (req, res) => {
  const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
  const platform = req.body?.platform;
  const deviceId = req.body?.deviceId;
  if (
    !/^Expo(nent)?PushToken\[[^\]\r\n]{1,220}\]$/.test(token) ||
    token.length > 255
  ) {
    return res.status(400).json({ message: "A valid Expo push token is required." });
  }
  if (!["ios", "android", "web"].includes(platform)) {
    return res.status(400).json({ message: "platform must be ios, android, or web." });
  }
  if (
    deviceId !== undefined &&
    (typeof deviceId !== "string" || deviceId.trim().length > 160)
  ) {
    return res.status(400).json({ message: "deviceId must be 160 characters or less." });
  }

  try {
    const cleanupCredential = createCleanupCredential();
    const existing = await DeviceToken.findOne({ token }).select("_id");
    const deviceToken = await DeviceToken.findOneAndUpdate(
      { token },
      {
        $set: {
          userId: req.user.userId,
          cleanupCredentialHash: hashCleanupCredential(cleanupCredential),
          platform,
          deviceId: deviceId?.trim() || null,
          active: true,
          lastSeenAt: new Date(),
        },
        $setOnInsert: { token },
      },
      { new: true, upsert: true, runValidators: true },
    );
    return res.status(existing ? 200 : 201).json({
      deviceToken: {
        id: String(deviceToken._id),
        platform: deviceToken.platform,
        createdAt: deviceToken.createdAt,
      },
      cleanupCredential,
    });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ message: "This device token is already registered." });
    }
    return res.status(500).json({ message: "Unable to register device token." });
  }
};

exports.cleanupDeviceToken = async (req, res) => {
  const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
  const credential =
    typeof req.body?.cleanupCredential === "string"
      ? req.body.cleanupCredential
      : "";
  try {
    if (
      token &&
      token.length <= 255 &&
      /^[A-Za-z0-9_-]{40,64}$/.test(credential)
    ) {
      await DeviceToken.deleteOne({
        token,
        cleanupCredentialHash: hashCleanupCredential(credential),
      });
    }
    return res.status(200).json({ removed: true });
  } catch {
    return res.status(500).json({ message: "Unable to remove device token." });
  }
};

exports.removeDeviceToken = async (req, res) => {
  const token =
    typeof req.body?.token === "string" ? req.body.token.trim() : "";
  if (!token || token.length > 255) {
    return res.status(400).json({ message: "A valid device token is required." });
  }
  try {
    await DeviceToken.deleteOne({ userId: req.user.userId, token });
    return res.status(200).json({ removed: true });
  } catch {
    return res.status(500).json({ message: "Unable to remove device token." });
  }
};

exports.deleteNotification = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.notificationId)) {
    return res.status(400).json({ message: "Invalid notification id." });
  }
  try {
    const result = await Notification.deleteOne({
      _id: req.params.notificationId,
      recipientId: req.user.userId,
    });
    if (!result.deletedCount) {
      return res.status(404).json({ message: "Notification not found." });
    }
    return res.status(200).json({ deleted: true });
  } catch {
    return res.status(500).json({ message: "Unable to delete notification." });
  }
};

exports.deleteAllNotifications = async (req, res) => {
  try {
    const result = await Notification.deleteMany({
      recipientId: req.user.userId,
    });
    return res.status(200).json({ deletedCount: result.deletedCount || 0 });
  } catch {
    return res.status(500).json({ message: "Unable to delete notifications." });
  }
};

exports._test = { serializeNotification, hashCleanupCredential };
