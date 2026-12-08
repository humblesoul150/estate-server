const mongoose = require("mongoose");
const { randomUUID } = require("node:crypto");
const Users = require("../models/user");
const UserBanAudit = require("../models/userBanAudit");
const logger = require("../configs/logger");
const { getPortfolioAppIntegrations } = require("../utils/portfolioAppIntegrations");

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_BAN_REASON_LENGTH = 500;
const USER_EXPORT_FIELDS = [
  "firstName",
  "lastName",
  "avatar.url",
  "role",
  "email",
  "phoneNumber",
  "publicContact",
  "gender",
  "bio",
  "subscription",
  "coordinates",
  "isLoggedIn",
  "isOnline",
  "lastSeen",
  "createdAt",
  "isVerified",
  "isBanned.status",
  "isBanned.reason",
].join(" ");

const parsePageSize = (value) => {
  if (value === undefined) {
    return DEFAULT_PAGE_SIZE;
  }

  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    return null;
  }

  const pageSize = Number(value);
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_PAGE_SIZE
  ) {
    return null;
  }

  return pageSize;
};

const serializeUser = (user) => ({
  id: String(user._id),
  firstName: user.firstName ?? null,
  lastName: user.lastName ?? null,
  avatar: user.avatar?.url ? { url: user.avatar.url } : null,
  role: user.role ?? null,
  email: user.email ?? null,
  phoneNumber: user.phoneNumber ?? null,
  publicContact: {
    showEmail: Boolean(user.publicContact?.showEmail),
    showPhone: Boolean(user.publicContact?.showPhone),
  },
  gender: user.gender ?? null,
  bio: user.bio ?? "",
  subscription: Array.isArray(user.subscription)
    ? user.subscription.map((subscriptionId) => String(subscriptionId))
    : [],
  coordinates: user.coordinates
    ? {
        long: user.coordinates.long ?? null,
        lat: user.coordinates.lat ?? null,
      }
    : null,
  isLoggedIn: Boolean(user.isLoggedIn),
  isOnline: Boolean(user.isOnline),
  lastSeen: user.lastSeen ?? null,
  createdAt: user.createdAt ?? null,
  isVerified: Boolean(user.isVerified),
  isBanned: {
    status: Boolean(user.isBanned?.status),
    reason: user.isBanned?.reason ?? null,
  },
});

exports.listIntegrationUsers = async (req, res) => {
  const query = req.query || {};
  const pageSize = parsePageSize(query.limit);
  if (pageSize === null) {
    return res.status(400).json({
      message: `limit must be an integer between 1 and ${MAX_PAGE_SIZE}`,
    });
  }

  let cursor;
  if (query.cursor !== undefined) {
    if (
      typeof query.cursor !== "string" ||
      !mongoose.isValidObjectId(query.cursor)
    ) {
      return res.status(400).json({ message: "Invalid cursor" });
    }
    cursor = new mongoose.Types.ObjectId(query.cursor);
  }

  const search = typeof query.search === "string" ? query.search.trim() : "";
  if (
    search.length > 100
    || /[\u0000-\u001f]/.test(search)
    || (query.search !== undefined && typeof query.search !== "string")
  ) {
    return res.status(400).json({ message: "search must be 100 characters or fewer" });
  }
  const verification = query.verification;
  if (
    verification !== undefined
    && !["verified", "unverified"].includes(verification)
  ) {
    return res.status(400).json({ message: "verification must be verified or unverified" });
  }

  try {
    const filter = cursor ? { _id: { $gt: cursor } } : {};
    if (req.appIntegration && !req.appIntegration.legacy) {
      const configuredIntegrations = getPortfolioAppIntegrations();
      const appId = String(req.appIntegration.portfolioAppId || "");
      if (
        configuredIntegrations.length === 1
        && configuredIntegrations[0].portfolioAppId.toLowerCase() === appId.toLowerCase()
      ) {
        await Users.updateMany(
          { portfolioAppId: null },
          { $set: { portfolioAppId: configuredIntegrations[0].portfolioAppId } },
        );
      }
      filter.portfolioAppId = req.appIntegration.portfolioAppId;
    }
    if (verification === "verified") filter.isVerified = true;
    if (verification === "unverified") filter.isVerified = { $ne: true };
    if (search) {
      const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { firstName: { $regex: escapedSearch, $options: "i" } },
        { lastName: { $regex: escapedSearch, $options: "i" } },
        { email: { $regex: escapedSearch, $options: "i" } },
        { phoneNumber: { $regex: escapedSearch, $options: "i" } },
      ];
    }
    const users = await Users.find(filter)
      .select(USER_EXPORT_FIELDS)
      .sort({ _id: 1 })
      .limit(pageSize + 1)
      .lean();

    const hasMore = users.length > pageSize;
    const page = users.slice(0, pageSize);
    return res.status(200).json({
      users: page.map(serializeUser),
      pagination: {
        limit: pageSize,
        hasMore,
        nextCursor: hasMore ? String(page[page.length - 1]._id) : null,
      },
      capabilities: { activeSubscriptions: false },
    });
  } catch (error) {
    logger.error("Integration user export failed", { message: error.message });
    return res.status(500).json({ message: "Unable to export users" });
  }
};

exports.getServerHealth = async (req, res) => {
  res.status(200).json({ status: "ok", message: "Server is healthy" });
};

const parseBanReason = (body, action) => {
  if (body === undefined && action === "unban") {
    return { valid: true, reason: null };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { valid: false };
  }
  if (Object.keys(body).some((key) => key !== "reason")) {
    return { valid: false };
  }

  if (body.reason === undefined && action === "unban") {
    return { valid: true, reason: null };
  }
  if (typeof body.reason !== "string") {
    return { valid: false };
  }

  const reason = body.reason.trim();
  if (
    (action === "ban" && !reason) ||
    reason.length > MAX_BAN_REASON_LENGTH
  ) {
    return { valid: false };
  }

  return { valid: true, reason: reason || null };
};

const applyUserBanChange = async (req, res, action) => {
  const userId = req.params.userId;
  if (!mongoose.isValidObjectId(userId)) {
    return res.status(400).json({ message: "Invalid user ID" });
  }

  const parsedReason = parseBanReason(req.body, action);
  if (!parsedReason.valid) {
    return res.status(400).json({
      message:
        action === "ban"
          ? "A reason of 1 to 500 characters is required to ban a user."
          : "Reason must be a string of at most 500 characters; no other fields are allowed.",
    });
  }

  const requestId = randomUUID();
  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    const user = await Users.findById(userId)
      .select("portfolioAppId isBanned.status isBanned.reason")
      .session(session);
    if (!user) {
      await session.abortTransaction();
      return res.status(404).json({ message: "User not found" });
    }
    if (
      req.appIntegration &&
      !req.appIntegration.legacy &&
      String(user.portfolioAppId || "") !==
        String(req.appIntegration.portfolioAppId || "")
    ) {
      await session.abortTransaction();
      return res.status(404).json({ message: "User not found" });
    }

    const currentlyBanned = Boolean(user.isBanned?.status);
    const shouldBeBanned = action === "ban";
    const statusChanged = currentlyBanned !== shouldBeBanned;
    if (statusChanged) {
      const update = {
        "isBanned.status": shouldBeBanned,
        "isBanned.reason": shouldBeBanned ? parsedReason.reason : null,
      };
      if (shouldBeBanned) {
        update.isLoggedIn = false;
        update.isOnline = false;
        update.lastSeen = new Date();
      }

      const updateResult = await Users.updateOne(
        {
          _id: user._id,
          ...(req.appIntegration && !req.appIntegration.legacy
            ? { portfolioAppId: req.appIntegration.portfolioAppId }
            : {}),
        },
        { $set: update },
        { session },
      );
      if (updateResult.matchedCount !== 1) {
        throw new Error("User ban state changed concurrently");
      }

      await UserBanAudit.create(
        [
          {
            userId: user._id,
            action,
            previousStatus: currentlyBanned,
            status: shouldBeBanned,
            reason: parsedReason.reason,
            actor: "integration-api",
            requestId,
          },
        ],
        { session },
      );
    }

    await session.commitTransaction();
  } catch (error) {
    if (session?.inTransaction()) {
      await session.abortTransaction();
    }
    logger.error("Integration user ban update failed", {
      userId,
      action,
      requestId,
      message: error.message,
    });
    return res.status(500).json({ message: "Unable to update user ban status" });
  } finally {
    await session?.endSession();
  }

  if (action === "ban") {
    try {
      const io = req.app.get("io");
      if (!io) throw new Error("Socket server is unavailable");
      io.in(`user:${userId}`).disconnectSockets(true);
    } catch (error) {
      logger.error("Banned user sockets could not be disconnected", {
        userId,
        requestId,
        message: error.message,
      });
      return res.status(503).json({
        code: "BAN_APPLIED_SESSION_DISCONNECT_FAILED",
        requestId,
        message:
          "The ban was applied, but active sessions could not be disconnected. Retry this request.",
      });
    }
  }

  return res.status(200).json({
    success: true,
    userId: String(userId),
    requestId,
    isBanned: { status: action === "ban" },
  });
};

exports.banUser = (req, res) => applyUserBanChange(req, res, "ban");
exports.unbanUser = (req, res) => applyUserBanChange(req, res, "unban");
