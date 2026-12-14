const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const Users = require("../models/user");
const Properties = require("../models/property");
const Messages = require("../models/message");
const Conversations = require("../models/converation");
const cloudinary = require("../configs/cloudinary");
const {
  DEFAULT_NOTIFICATION_PREFERENCES,
  getApplicableNotificationFields,
  isPlainObject,
  serializeNotificationPreferences,
  validateNotificationPreferencePatch,
} = require("../utils/notificationPreferences");
const {
  enqueueNotificationEvent,
  withSession,
  withNotificationTransaction,
} = require("../utils/notificationOutbox");
const logger = require("../configs/logger");
const {
  findPortfolioAppIntegration,
} = require("../utils/portfolioAppIntegrations");

const PUBLIC_LISTER_ROLES = new Set(["admin", "landlord", "propertyManager"]);
const PUBLIC_PROFILE_FIELDS =
  "firstName lastName email phoneNumber role avatar bio publicContact createdAt averageRating totalReviews ratingCount lastReviewedAt";

const serializePublicProfile = (user) => {
  const profile = {
    id: String(user._id),
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role,
    avatar: { url: user.avatar?.url },
    bio: user.bio || "",
    createdAt: user.createdAt,
    averageRating: Number(user.averageRating ?? 0),
    totalReviews: Number(user.totalReviews ?? 0),
    ratingCount: Number(user.ratingCount ?? 0),
    lastReviewedAt: user.lastReviewedAt || null,
  };
  if (user.publicContact?.showPhone && user.phoneNumber) {
    profile.phoneNumber = user.phoneNumber;
  }
  if (user.publicContact?.showEmail && user.email) {
    profile.email = user.email;
  }
  return profile;
};

const uploadBuffer = (buffer, options) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      options,
      (error, result) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(result);
      },
    );

    stream.end(buffer);
  });

const deleteCloudinaryImage = async (publicId) => {
  if (!publicId) {
    return;
  }

  try {
    const result = await cloudinary.uploader.destroy(publicId, {
      resource_type: "image",
    });
    if (result?.result !== "ok" && result?.result !== "not found") {
      console.error("Cloudinary avatar cleanup returned an unexpected result:", result);
    }
  } catch (error) {
    console.error("Cloudinary avatar cleanup error:", error.message);
  }
};

const toggleSavedPropertyIds = (savedPropertyIds = [], propertyId) => {
  const normalized = (savedPropertyIds || []).map((id) => String(id));
  const targetId = String(propertyId);

  if (normalized.includes(targetId)) {
    return normalized.filter((id) => id !== targetId);
  }

  return [...normalized, targetId];
};

const normalizeSearchHistoryEntry = (entry = {}) => {
  const query = String(entry.query ?? "").trim().replace(/\s+/g, " ");
  if (!query) {
    return null;
  }

  const purpose = typeof entry.purpose === "string" ? entry.purpose.trim() : "";
  const category = typeof entry.category === "string" ? entry.category.trim() : "";
  const now = new Date();

  return {
    id: new mongoose.Types.ObjectId().toString(),
    query,
    purpose: purpose || undefined,
    category: category || undefined,
    createdAt: now.toISOString(),
    expiresAt: new Date(
      now.getTime() + 3 * 24 * 60 * 60 * 1000,
    ).toISOString(),
  };
};

const pruneExpiredSearchHistory = (entries = [], now = Date.now()) => {
  return (entries || []).filter((entry) => {
    if (!entry) {
      return false;
    }

    const expiresAt = entry.expiresAt
      ? new Date(entry.expiresAt).getTime()
      : new Date(entry.createdAt ?? now).getTime() + 3 * 24 * 60 * 60 * 1000;

    return expiresAt > now;
  });
};

const limitSearchHistory = (entries = [], maxEntries = 5) => {
  return [...(entries || [])]
    .filter(Boolean)
    .sort(
      (first, second) =>
        new Date(second.createdAt ?? 0).getTime() -
        new Date(first.createdAt ?? 0).getTime(),
    )
    .slice(0, maxEntries);
};

exports.toggleSavedPropertyIds = toggleSavedPropertyIds;
exports.normalizeSearchHistoryEntry = normalizeSearchHistoryEntry;
exports.pruneExpiredSearchHistory = pruneExpiredSearchHistory;
exports.limitSearchHistory = limitSearchHistory;

const toProfileUser = (user) => {
  const result = user.toObject();
  delete result.notificationPreferences;
  delete result.notificationPreferencesVersion;
  return result;
};

const toSafeUser = (user) => {
  const result = toProfileUser(user);
  result.id = String(result._id);
  result.username = result.email;
  delete result._id;
  delete result.__v;
  delete result.password;
  return result;
};

exports.updateAvatar = async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "Avatar image is required" });
  }

  try {
    const user = await Users.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const previousPublicId = user.avatar?.publicId;
    const uploadResult = await uploadBuffer(req.file.buffer, {
      folder: "estate-app/profile-images",
      resource_type: "image",
    });

    try {
      user.avatar = {
        url: uploadResult.secure_url,
        publicId: uploadResult.public_id,
      };
      await user.save();
    } catch (error) {
      await deleteCloudinaryImage(uploadResult.public_id);
      throw error;
    }

    await deleteCloudinaryImage(previousPublicId);

    return res.status(200).json({
      success: true,
      user: toProfileUser(user),
    });
  } catch (error) {
    console.error("Avatar upload error:", error.message);
    return res.status(500).json({ message: "Unable to upload avatar" });
  }
};

exports.removeAvatar = async (req, res) => {
  try {
    const user = await Users.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const previousPublicId = user.avatar?.publicId;
    user.avatar = { url: null, publicId: null };
    await user.save();

    await deleteCloudinaryImage(previousPublicId);

    return res.status(200).json({
      success: true,
      message: "Profile photo removed",
      user: toProfileUser(user),
    });
  } catch (error) {
    console.error("Avatar removal error:", error.message);
    return res.status(500).json({ message: "Unable to remove profile photo" });
  }
};

exports.updateProfile = async (req, res) => {
  const allowedFields = [
    "firstName",
    "lastName",
    "email",
    "dob",
    "gender",
    "nin",
    "phoneNumber",
  ];
  const updates = {};

  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(req.body, field)) {
      updates[field] =
        typeof req.body[field] === "string" ? req.body[field].trim() : "";
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "bio")) {
      if (typeof req.body.bio !== "string") {
        return res.status(400).json({ message: "Bio must be text" });
      }
      updates.bio = req.body.bio.trim();
      if (updates.bio.length > 280) {
        return res
          .status(400)
          .json({ message: "Bio must be 280 characters or less" });
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body, "publicContact")) {
      const publicContact = req.body.publicContact;
      const allowedContactFields = ["showPhone", "showEmail"];
      if (
        !publicContact ||
        typeof publicContact !== "object" ||
        Array.isArray(publicContact) ||
        Object.keys(publicContact).some(
          (field) => !allowedContactFields.includes(field),
        ) ||
        Object.values(publicContact).some((value) => typeof value !== "boolean")
      ) {
        return res
          .status(400)
          .json({ message: "Invalid public contact settings" });
      }
      updates.publicContact = publicContact;
    }
  }

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ message: "No profile fields provided" });
  }

  if (
    Object.prototype.hasOwnProperty.call(updates, "nin") &&
    !["admin", "landlord", "propertyManager"].includes(req.user.role)
  ) {
    return res
      .status(403)
      .json({ message: "Only admin accounts can update NIN" });
  }

  if (
    updates.gender !== undefined &&
    !["male", "female", "other"].includes(updates.gender.toLowerCase())
  ) {
    return res.status(400).json({ message: "Invalid gender" });
  }

  if (updates.gender !== undefined) {
    updates.gender = updates.gender.toLowerCase();
  }

  if (updates.email !== undefined) {
    updates.email = updates.email.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.email)) {
      return res
        .status(400)
        .json({ message: "A valid email address is required" });
    }
  }

  if (
    (updates.firstName !== undefined && !updates.firstName) ||
    (updates.lastName !== undefined && !updates.lastName) ||
    (updates.phoneNumber !== undefined && !updates.phoneNumber)
  ) {
    return res
      .status(400)
      .json({ message: "Name and phone fields cannot be empty" });
  }

  try {
    const user = await Users.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    if (
      (updates.bio !== undefined || updates.publicContact !== undefined) &&
      !["landlord", "propertyManager"].includes(user.role)
    ) {
      return res.status(403).json({
        message:
          "Only landlords and property managers can edit public profiles",
      });
    }

    if (
      updates.email &&
      (await Users.exists({
        email: {
          $regex: `^${updates.email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
          $options: "i",
        },
        _id: { $ne: user._id },
      }))
    ) {
      return res.status(409).json({ message: "Email is already in use" });
    }

    if (updates.nin === "") {
      user.nin = undefined;
      delete updates.nin;
    }
    if (updates.publicContact) {
      user.publicContact = {
        showPhone:
          updates.publicContact.showPhone ??
          user.publicContact?.showPhone ??
          false,
        showEmail:
          updates.publicContact.showEmail ??
          user.publicContact?.showEmail ??
          false,
      };
      delete updates.publicContact;
    }
    Object.assign(user, updates);
    await user.save();
    return res.status(200).json({ success: true, user: toSafeUser(user) });
  } catch (error) {
    if (error.code === 11000) {
      return res
        .status(409)
        .json({ message: "Phone or NIN is already in use" });
    }
    console.error("Profile update error:", error.message);
    return res.status(500).json({ message: "Unable to update profile" });
  }
};

exports.getSavedProperties = async (req, res) => {
  try {
    const user = await Users.findById(req.user.userId).select("saved");
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const savedIds = user.saved || [];
    const properties = await Properties.find({ _id: { $in: savedIds } });
    const propertiesById = new Map(
      properties.map((property) => [String(property._id), property]),
    );
    const savedProperties = savedIds
      .map((propertyId) => propertiesById.get(String(propertyId)))
      .filter(Boolean);
    const resolvedIds = new Set(
      savedProperties.map((property) => String(property._id)),
    );
    const staleIds = savedIds.filter(
      (propertyId) => !resolvedIds.has(String(propertyId)),
    );
    if (staleIds.length) {
      await Users.updateOne(
        { _id: user._id },
        { $pull: { saved: { $in: staleIds } } },
      );
    }

    const savedPropertyIds = savedProperties.map((property) =>
      String(property._id),
    );
    return res.status(200).json({
      success: true,
      savedPropertyIds,
      savedCount: savedPropertyIds.length,
      properties: savedProperties,
    });
  } catch (error) {
    console.error("Error fetching saved properties:", error.message);
    return res.status(500).json({ message: "Unable to load saved properties" });
  }
};

exports.getSearchHistory = async (req, res) => {
  try {
    const user = await Users.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const nextHistory = limitSearchHistory(
      pruneExpiredSearchHistory(user.searchHistory || []),
      5,
    );

    if (JSON.stringify(nextHistory) !== JSON.stringify(user.searchHistory || [])) {
      user.searchHistory = nextHistory;
      await user.save();
    }

    return res.status(200).json({ success: true, history: nextHistory });
  } catch (error) {
    console.error("Error fetching search history:", error.message);
    return res.status(500).json({ message: "Unable to load search history" });
  }
};

exports.addSearchHistory = async (req, res) => {
  try {
    const normalizedEntry = normalizeSearchHistoryEntry(req.body);
    if (!normalizedEntry) {
      return res.status(400).json({ message: "Search query is required" });
    }

    const user = await Users.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const existingHistory = pruneExpiredSearchHistory(user.searchHistory || []);
    const dedupedHistory = existingHistory.filter((entry) => {
      const sameQuery =
        String(entry.query ?? "").toLowerCase() !==
        normalizedEntry.query.toLowerCase();
      const samePurpose =
        (entry.purpose ?? "") !== (normalizedEntry.purpose ?? "");
      const sameCategory =
        (entry.category ?? "") !== (normalizedEntry.category ?? "");
      return sameQuery || samePurpose || sameCategory;
    });

    const nextHistory = limitSearchHistory(
      [normalizedEntry, ...dedupedHistory],
      5,
    );

    user.searchHistory = nextHistory;
    await user.save();

    return res.status(200).json({ success: true, history: nextHistory });
  } catch (error) {
    console.error("Error saving search history:", error.message);
    return res.status(500).json({ message: "Unable to save search history" });
  }
};

exports.clearSearchHistory = async (req, res) => {
  try {
    const user = await Users.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.searchHistory = [];
    await user.save();

    return res.status(200).json({ success: true, history: [] });
  } catch (error) {
    console.error("Error clearing search history:", error.message);
    return res.status(500).json({ message: "Unable to clear search history" });
  }
};

exports.getNotificationPreferences = async (req, res) => {
  try {
    const user = await Users.findById(req.user.userId).select(
      "role notificationPreferences notificationPreferencesVersion",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    return res.status(200).json({
      success: true,
      configured: Number(user.notificationPreferencesVersion ?? 0) >= 1,
      preferences: serializeNotificationPreferences(
        user.notificationPreferences,
        user.role,
      ),
    });
  } catch (error) {
    console.error("Error fetching notification preferences:", error.message);
    return res
      .status(500)
      .json({ message: "Unable to load notification preferences" });
  }
};

exports.updateNotificationPreferences = async (req, res) => {
  const body = req.body;
  if (!isPlainObject(body)) {
    return res.status(400).json({ message: "Request body must be an object." });
  }
  if (
    Object.keys(body).some(
      (field) => !["preferences", "initialize"].includes(field),
    ) ||
    (body.initialize !== undefined && typeof body.initialize !== "boolean")
  ) {
    return res.status(400).json({ message: "Invalid notification preference request." });
  }

  try {
    const userId = req.user.userId;
    const user = await Users.findById(userId).select(
      "role notificationPreferences notificationPreferencesVersion",
    );
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const validation = validateNotificationPreferencePatch(
      body.preferences,
      user.role,
    );
    if (!validation.valid) {
      return res
        .status(validation.status)
        .json({ message: validation.message });
    }

    const isConfigured =
      Number(user.notificationPreferencesVersion ?? 0) >= 1;
    if (isConfigured && body.initialize === true) {
      return res.status(200).json({
        success: true,
        configured: true,
        preferences: serializeNotificationPreferences(
          user.notificationPreferences,
          user.role,
        ),
      });
    }

    const fields = getApplicableNotificationFields(user.role);
    const values = isConfigured
      ? body.preferences
      : {
          ...DEFAULT_NOTIFICATION_PREFERENCES,
          ...body.preferences,
        };
    const updates = {};
    for (const field of isConfigured ? Object.keys(body.preferences) : fields) {
      updates[`notificationPreferences.${field}`] = values[field];
    }

    let updatedUser;
    if (!isConfigured) {
      updates.notificationPreferencesVersion = 1;
      const initialization = await Users.updateOne(
        {
          _id: userId,
          $or: [
            { notificationPreferencesVersion: 0 },
            { notificationPreferencesVersion: { $exists: false } },
          ],
        },
        { $set: updates },
        { runValidators: true },
      );

      if (initialization.modifiedCount > 0) {
        updatedUser = await Users.findById(userId).select(
          "role notificationPreferences notificationPreferencesVersion",
        );
      } else {
        updatedUser = await Users.findById(userId).select(
          "role notificationPreferences notificationPreferencesVersion",
        );
        if (!updatedUser) {
          return res.status(404).json({ message: "User not found" });
        }
        if (body.initialize !== true) {
          const concurrentUpdates = {};
          for (const [field, value] of Object.entries(body.preferences)) {
            concurrentUpdates[`notificationPreferences.${field}`] = value;
          }
          updatedUser = await Users.findByIdAndUpdate(
            userId,
            { $set: concurrentUpdates },
            { new: true, runValidators: true },
          ).select("role notificationPreferences notificationPreferencesVersion");
        }
      }
    } else {
      updatedUser = await Users.findByIdAndUpdate(
        userId,
        { $set: updates },
        { new: true, runValidators: true },
      ).select("role notificationPreferences notificationPreferencesVersion");
    }

    if (!updatedUser) {
      return res.status(404).json({ message: "User not found" });
    }

    return res.status(200).json({
      success: true,
      configured: true,
      preferences: serializeNotificationPreferences(
        updatedUser.notificationPreferences,
        updatedUser.role,
      ),
    });
  } catch (error) {
    console.error("Error saving notification preferences:", error.message);
    return res
      .status(500)
      .json({ message: "Unable to save notification preferences" });
  }
};

const updateSavedProperty = async (req, res, desiredSaved) => {
  try {
    const propertyId = req.params.propertyId;

    if (!mongoose.Types.ObjectId.isValid(propertyId)) {
      return res.status(400).json({ message: "Invalid property id" });
    }

    const result = await withNotificationTransaction(async (session) => {
      const property = await withSession(
        Properties.findById(propertyId),
        session,
      );
      if (!property) {
        return res.status(404).json({ message: "Property not found" });
      }
      if (String(property.ownerId) === String(req.user.userId)) {
        return res
          .status(403)
          .json({ message: "You cannot save your own property" });
      }

      const user = await withSession(Users.findById(req.user.userId), session);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const savedIds = user.saved.map((id) => String(id));
      const isSaved = savedIds.includes(propertyId);
      const nextSaved = desiredSaved ?? !isSaved;

      if (nextSaved !== isSaved) {
        if (nextSaved) {
          user.saved.addToSet(property._id);
        } else {
          user.saved.pull(property._id);
        }
        await user.save({ session });
      }
      if (nextSaved && !isSaved) {
        const savedAt = user.updatedAt?.getTime?.() || Date.now();
        await enqueueNotificationEvent(session, {
          eventKey: `property-saved:${String(property._id)}:${String(user._id)}:${savedAt}`,
          type: "property_saved",
          payload: {
            property: {
              _id: property._id,
              ownerId: property.ownerId,
              name: property.name,
            },
            saverId: String(user._id),
            savedAt,
          },
        });
      }

      return {
        success: true,
        saved: nextSaved,
        savedPropertyIds: user.saved.map((id) => String(id)),
        savedCount: user.saved.length,
      };
    }, req.app);
    if (result === res) return res;
    return res.status(200).json(result);
  } catch (error) {
    console.error("Error updating saved property:", error.message);
    return res.status(500).json({ message: "Unable to update saved property" });
  }
};

exports.toggleSavedProperty = (req, res) =>
  updateSavedProperty(req, res, null);
exports.saveProperty = (req, res) => updateSavedProperty(req, res, true);
exports.unsaveProperty = (req, res) => updateSavedProperty(req, res, false);

exports.getPublicProfile = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(404).json({ message: "Lister profile not found" });
    }

    const user = await Users.findById(req.params.userId).select(
      PUBLIC_PROFILE_FIELDS,
    );
    if (!user || !PUBLIC_LISTER_ROLES.has(user.role)) {
      return res.status(404).json({ message: "Lister profile not found" });
    }

    return res.status(200).json({ user: serializePublicProfile(user) });
  } catch (error) {
    console.error("Public lister profile lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load lister profile" });
  }
};

exports.getPublicProfilesBatch = async (req, res) => {
  const userIds = req.body?.userIds;
  if (
    !Array.isArray(userIds) ||
    userIds.length === 0 ||
    userIds.length > 100 ||
    userIds.some(
      (userId) =>
        typeof userId !== "string" ||
        !mongoose.Types.ObjectId.isValid(userId),
    )
  ) {
    return res.status(400).json({
      message: "Provide between 1 and 100 valid lister IDs.",
    });
  }

  try {
    const uniqueIds = [...new Set(userIds)];
    const users = await Users.find({ _id: { $in: uniqueIds } }).select(
      PUBLIC_PROFILE_FIELDS,
    );
    const profilesById = new Map(
      users
        .filter((user) => PUBLIC_LISTER_ROLES.has(user.role))
        .map((user) => {
          const profile = serializePublicProfile(user);
          return [profile.id, profile];
        }),
    );

    return res.status(200).json({
      users: uniqueIds
        .map((userId) => profilesById.get(userId))
        .filter(Boolean),
    });
  } catch (error) {
    console.error("Public lister profiles lookup failed:", error.message);
    return res.status(500).json({ message: "Unable to load lister profiles" });
  }
};

exports.changePassword = async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res
      .status(400)
      .json({ message: "Current and new passwords are required" });
  }
  if (String(newPassword).length < 8) {
    return res
      .status(400)
      .json({ message: "New password must be at least 8 characters" });
  }

  try {
    const user = await Users.findById(req.user.userId).select("+password");
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    if (!(await bcrypt.compare(String(currentPassword), user.password))) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }

    user.password = await bcrypt.hash(String(newPassword), 10);
    await user.save();
    return res.status(200).json({ success: true, message: "Password updated" });
  } catch (error) {
    console.error("Password change error:", error.message);
    return res.status(500).json({ message: "Unable to update password" });
  }
};

exports.verifyCurrentPassword = async (req, res) => {
  const { currentPassword } = req.body || {};
  if (typeof currentPassword !== "string" || !currentPassword) {
    return res.status(400).json({ message: "Your current password is required." });
  }

  try {
    const user = await Users.findById(req.user.userId).select("+password");
    if (!user) {
      return res.status(404).json({ message: "User not found." });
    }
    if (!(await bcrypt.compare(currentPassword, user.password))) {
      return res.status(403).json({ message: "Current password is incorrect." });
    }

    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("Password verification failed:", error.message);
    return res.status(500).json({ message: "Unable to verify your password." });
  }
};

exports.deleteAccount = async (req, res) => {
  const { password } = req.body;
  if (!password) {
    return res
      .status(400)
      .json({ message: "Password confirmation is required" });
  }

  const session = await mongoose.startSession();
  let avatarPublicId;
  let attachmentPublicIds = [];

  try {
    await session.withTransaction(async () => {
      const user = await Users.findById(req.user.userId)
        .select("+password")
        .session(session);
      if (!user) {
        const error = new Error("User not found");
        error.statusCode = 404;
        throw error;
      }
      if (!(await bcrypt.compare(String(password), user.password))) {
        const error = new Error("Password is incorrect");
        error.statusCode = 400;
        throw error;
      }

      avatarPublicId = user.avatar?.publicId;
      const relatedMessages = await Messages.find({
        $or: [{ sender: user._id }, { receiver: user._id }],
      })
        .select("attachment.publicId")
        .session(session);
      attachmentPublicIds = relatedMessages
        .map((message) => message.attachment?.publicId)
        .filter(Boolean);

      await Properties.updateMany(
        { owner: user._id },
        {
          $set: {
            owner: null,
            isArchived: true,
            archivedAt: new Date(),
          },
        },
        { session },
      );

      await Messages.updateMany(
        { $or: [{ sender: user._id }, { receiver: user._id }] },
        {
          $set: {
            text: "",
            deleted: true,
            "attachment.url": null,
            "attachment.publicId": null,
            "attachment.fileName": null,
            "attachment.fileSize": null,
          },
        },
        { session },
      );

      await Conversations.updateMany(
        { participants: user._id },
        { $pull: { participants: user._id } },
        { session },
      );
      await Users.deleteOne({ _id: user._id }, { session });
    });

    await Promise.allSettled(
      [avatarPublicId, ...attachmentPublicIds]
        .filter(Boolean)
        .map((publicId) => deleteCloudinaryImage(publicId)),
    );
    return res.status(200).json({ success: true, message: "Account deleted" });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    console.error("Account deletion error:", error.message);
    return res.status(500).json({ message: "Unable to delete account" });
  } finally {
    await session.endSession();
  }
};

exports.assignPortfolioApp = async (req, res) => {
  const { userId } = req.params;
  const appId = req.body?.appId;
  if (
    !mongoose.isValidObjectId(userId) ||
    !req.body ||
    typeof req.body !== "object" ||
    Array.isArray(req.body) ||
    Object.keys(req.body).some((key) => key !== "appId") ||
    !(appId === null || (typeof appId === "string" && mongoose.isValidObjectId(appId)))
  ) {
    return res.status(400).json({ message: "A valid user ID and appId are required." });
  }

  try {
    const actor = await Users.findById(req.user?.userId).select("role").lean();
    if (actor?.role !== "admin") {
      return res.status(403).json({ message: "Administrator access is required." });
    }

    if (appId && !findPortfolioAppIntegration(appId)) {
      return res.status(400).json({
        message: "The appId is not configured in the Portfolio app integrations.",
      });
    }

    const user = await Users.findByIdAndUpdate(
      userId,
      { $set: { portfolioAppId: appId } },
      { new: true, runValidators: true },
    ).select("_id portfolioAppId");
    if (!user) return res.status(404).json({ message: "User not found." });

    return res.status(200).json({
      success: true,
      userId: String(user._id),
      portfolioAppId: user.portfolioAppId ? String(user.portfolioAppId) : null,
    });
  } catch (error) {
    logger.error("Portfolio app assignment failed", { message: error.message });
    return res.status(500).json({ message: "Unable to update the user's app assignment." });
  }
};
