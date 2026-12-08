const mongoose = require("mongoose");
const { Readable } = require("stream");
const logger = require("../configs/logger");
const Property = require("../models/property");
const Listing = require("../models/listing");
const Users = require("../models/user");
const bcrypt = require("bcryptjs");
const cloudinary = require("../configs/cloudinary");
const SUPPORTED_CURRENCIES = require("../utils/currencies");
const {
  AVAILABILITY_STATUSES,
  MAX_UNITS_PER_REQUEST,
  OCCUPANCY_STATUSES,
  getUnitAvailabilityStatus,
  getUnitCounts,
  getUnitOccupancyStatus,
  isArchivedUnit,
  isUnitAvailableForPurpose,
  normalizeUnit,
  validateUnitList,
} = require("../utils/propertyUnits");
const {
  enqueueNotificationEvent,
  withSession,
  withNotificationTransaction,
} = require("../utils/notificationOutbox");

const uploadImage = (file) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: "estate/properties", resource_type: "image" },
      (error, result) => {
        if (error) return reject(error);
        return resolve(result);
      },
    );
    Readable.from(file.buffer).pipe(stream);
  });

const persistImages = async (images = [], files = [], preserveExisting = false) =>
  Promise.all(
    images.map(async (image) => {
      if (
        preserveExisting &&
        image?.uploadIndex === undefined &&
        typeof image?.url === "string" &&
        /^https?:\/\//i.test(image.url)
      ) {
        return {
          title: image.title || "Property image",
          url: image.url,
          publicId: image.publicId ?? image.public_id,
        };
      }

      const file = files[Number(image.uploadIndex)];
      if (!file) {
        throw new Error("An uploaded property image is missing.");
      }
      const uploaded = await uploadImage(file);
      return {
        title: image.title || "Property image",
        url: uploaded.secure_url,
        publicId: uploaded.public_id,
      };
    }),
  );

const isValidPrimaryImageIndex = (index, imageCount) =>
  index === undefined ||
  index === null ||
  (Number.isInteger(index) && index >= 0 && index < imageCount);

const resolvePrimaryImagePublicId = (
  images,
  primaryImageIndex,
  previousPrimaryImagePublicId,
) => {
  if (Number.isInteger(primaryImageIndex)) {
    return images[primaryImageIndex]?.publicId;
  }

  return (
    images.find(
      (image) => image.publicId === previousPrimaryImagePublicId,
    )?.publicId ?? images[0]?.publicId
  );
};

const serializeMarketplaceProperty = (property) => property.toJSON();

const getListingPurpose = (property) =>
  property.listings?.find((listing) => listing.status === "published")?.purpose ??
  property.listings?.[0]?.purpose ??
  "rent";

const serializePublicMarketplaceProperty = (property) => {
  const serialized = serializeMarketplaceProperty(property);
  const purpose = getListingPurpose(serialized);
  const counts = getUnitCounts(serialized.units, purpose);

  return {
    ...serialized,
    units: (serialized.units ?? [])
      .filter((unit) => isUnitAvailableForPurpose(unit, purpose))
      .map(normalizeUnit),
    units_available: counts.available,
    unitCounts: { [purpose]: counts },
  };
};

const normalizePropertyUnits = async (
  units,
  files,
  existingUnits = [],
  preserveExistingImages = false,
) =>
  Promise.all(
    units.map(async (unit) => {
      const submittedId = unit?._id ?? unit?.id;
      const existing = submittedId
        ? existingUnits.find(
            (candidate) =>
              String(candidate._id ?? candidate.id) === String(submittedId),
          )
        : undefined;
      const unitFields = { ...unit };
      delete unitFields._id;
      delete unitFields.id;
      delete unitFields.propertyId;
      const existingState = existing
        ? {
            occupancyStatus: getUnitOccupancyStatus(existing),
            availabilityStatus: getUnitAvailabilityStatus(existing),
            isAvailable:
              getUnitAvailabilityStatus(existing) === "available",
            isArchived: isArchivedUnit(existing),
            archivedAt: existing.archivedAt ?? null,
          }
        : { isArchived: false, archivedAt: null };
      return {
        ...(existing ? { _id: existing._id } : {}),
        ...normalizeUnit({ ...unitFields, ...existingState }),
        images: await persistImages(
          Array.isArray(unit.images) ? unit.images : [],
          files,
          preserveExistingImages,
        ),
      };
    }),
  );

const findOwnedProperty = (propertyId, userId) =>
  Property.findOne({ _id: propertyId, ownerId: userId });

const findPropertyUnit = (property, unitId) =>
  (property.units ?? []).find(
    (unit) => String(unit._id ?? unit.id) === String(unitId),
  );

const updateAvailableUnitCount = async (property, purpose, session) => {
  let resolvedPurpose = purpose;
  if (!resolvedPurpose) {
    const listingQuery = withSession(Listing.findOne({
      propertyId: property._id,
      status: "published",
    }), session);
    const listing = await listingQuery;
    resolvedPurpose = listing?.purpose ?? "rent";
  }
  property.units_available = getUnitCounts(
    property.units,
    resolvedPurpose,
  ).available;
};

const createMarketplaceProperty = async (req, res) => {
  let property;
  try {
    let payload = req.body?.payload ?? req.body ?? {};
    if (typeof payload === "string") payload = JSON.parse(payload);
    if (!payload || typeof payload !== "object") {
      return res.status(400).json({ message: "A property payload is required." });
    }
    const listingCurrency =
      typeof payload.listing?.currency === "string"
        ? payload.listing.currency.trim().toUpperCase()
        : "";
    if (
      !payload.name?.trim() ||
      !payload.description?.trim() ||
      !payload.address?.trim() ||
      !payload.city?.trim() ||
      !payload.country?.trim() ||
      !payload.listing ||
      !["rent", "sale"].includes(payload.listing.purpose) ||
      !Number.isFinite(Number(payload.listing.price)) ||
      Number(payload.listing.price) < 0 ||
      !listingCurrency
    ) {
      return res.status(400).json({ message: "The property or listing details are invalid." });
    }
    if (!SUPPORTED_CURRENCIES.includes(listingCurrency)) {
      return res.status(400).json({ message: "Please choose a supported currency." });
    }
    const unitValidationError = validateUnitList(payload.units ?? []);
    if (unitValidationError) {
      return res.status(400).json({ message: unitValidationError });
    }

    const imageReferences = Array.isArray(payload.images) ? payload.images : [];
    if (!isValidPrimaryImageIndex(payload.primaryImageIndex, imageReferences.length)) {
      return res.status(400).json({ message: "Choose a valid primary property image." });
    }

    const files = req.files || [];
    const images = await persistImages(imageReferences, files);
    const units = (await normalizePropertyUnits(
      payload.units ?? [],
      files,
    )).map((unit) => ({
      ...unit,
      isArchived: false,
      archivedAt: null,
    }));
    let listing;
    await withNotificationTransaction(async (session) => {
      [property] = await Property.create([{
        name: payload.name.trim(),
        address: payload.address.trim(),
        city: payload.city.trim(),
        country: payload.country.trim(),
        category: payload.category,
        estate: payload.estate,
        propertyType: payload.propertyType,
        description: payload.description.trim(),
        location: payload.location,
        images,
        primaryImagePublicId: resolvePrimaryImagePublicId(
          images,
          payload.primaryImageIndex,
        ),
        features: payload.features || [],
        specifications: payload.specifications || [],
        policies: payload.policies,
        units,
        units_available: getUnitCounts(
          units,
          payload.listing.purpose,
        ).available,
        customizeUnits: units.length > 1,
        price_per_unit: Number(payload.listing.price),
        ownerId: req.user.userId,
        moderationStatus: "pending",
      }], { session });

      [listing] = await Listing.create([{
        propertyId: property._id,
        purpose: payload.listing.purpose,
        status: "draft",
        price: Number(payload.listing.price),
        currency: listingCurrency,
        billingPeriod:
          payload.listing.purpose === "sale"
            ? "one-time"
            : payload.listing.billingPeriod,
        serviceFee:
          payload.listing.serviceFee === "" || payload.listing.serviceFee == null
            ? undefined
            : Number(payload.listing.serviceFee),
        negotiable: Boolean(payload.listing.negotiable),
        availableFrom: payload.listing.availableFrom,
      }], { session });
      await enqueueNotificationEvent(session, {
        eventKey: `property-submitted:${String(property._id)}`,
        type: "property_submitted",
        payload: {
          property: { _id: property._id, name: property.name },
        },
      });
    }, req.app);

    return res.status(201).json({
      success: true,
      property: {
        ...serializeMarketplaceProperty(property),
        listings: [listing.toJSON()],
      },
    });
  } catch (error) {
    logger.error("Marketplace property creation failed", {
      message: error.message,
      userId: req.user?.userId,
    });
    return res.status(500).json({
      message: error.message || "Unable to create marketplace property.",
    });
  }
};

const getMarketplaceProperties = async (_req, res) => {
  try {
    const properties = await Property.find({
      moderationStatus: "approved",
      isArchived: { $ne: true },
    })
      .populate({ path: "listings", match: { status: "published" } })
      .sort({ createdAt: -1 });
    return res.status(200).json({
      properties: properties
        .filter((property) => property.listings.length > 0)
        .map(serializePublicMarketplaceProperty),
    });
  } catch (error) {
    logger.error("Marketplace properties could not be loaded", {
      message: error.message,
    });
    return res.status(500).json({ message: "Unable to load marketplace properties." });
  }
};

const getMarketplacePropertiesForReview = async (req, res) => {
  try {
    const filter =
      req.user?.role === "admin" ? {} : { ownerId: req.user.userId };
    const properties = await Property.find(filter)
      .populate("listings")
      .sort({ createdAt: -1 });
    return res.status(200).json({
      properties: properties.map(serializeMarketplaceProperty),
    });
  } catch (error) {
    logger.error("Marketplace review properties could not be loaded", {
      message: error.message,
    });
    return res.status(500).json({ message: "Unable to load properties for review." });
  }
};

const moderateMarketplaceProperty = async (req, res) => {
  try {
    const { status, reason } = req.body || {};
    if (!["pending", "approved", "rejected"].includes(status)) {
      return res.status(400).json({ message: "Invalid moderation status." });
    }
    const propertyFilter =
      req.user?.role === "admin"
        ? { _id: req.params.propertyId }
        : { _id: req.params.propertyId, ownerId: req.user.userId };
    const result = await withNotificationTransaction(async (session) => {
      const property = await withSession(Property.findOne(propertyFilter), session);
      if (!property) return null;
      const previousStatus = property.moderationStatus;

      const listingStatus =
        status === "approved" ? "published" : status === "rejected" ? "paused" : "draft";
      await Listing.updateMany(
        { propertyId: property._id },
        {
          $set: {
            status: listingStatus,
            ...(status === "approved" ? { publishedAt: new Date() } : {}),
          },
        },
        { session },
      );
      property.moderationStatus = status;
      property.moderationReason = status === "rejected" ? reason?.trim() : undefined;
      await property.save({ session });
      if (previousStatus !== status && ["approved", "rejected"].includes(status)) {
        await enqueueNotificationEvent(session, {
          eventKey: `property-${status}:${String(property._id)}:${property.updatedAt?.getTime?.() || Date.now()}`,
          type: "property_moderated",
          payload: {
            property: {
              _id: property._id,
              ownerId: property.ownerId,
              name: property.name,
              moderationReason: property.moderationReason,
              updatedAt: property.updatedAt,
            },
            status,
          },
        });
      }
      return String(property._id);
    }, req.app);
    if (!result) {
      return res.status(404).json({ message: "Property not found." });
    }
    const updated = await Property.findById(result).populate("listings");
    return res.status(200).json({
      success: true,
      property: serializeMarketplaceProperty(updated),
    });
  } catch (error) {
    logger.error("Marketplace moderation failed", {
      message: error.message,
      propertyId: req.params.propertyId,
    });
    return res.status(500).json({ message: "Unable to update property moderation." });
  }
};

const setMarketplacePropertyArchived = async (req, res, isArchived) => {
  const { propertyId } = req.params;
  if (!mongoose.isValidObjectId(propertyId)) {
    return res.status(400).json({ message: "A valid property id is required." });
  }

  try {
    const property = await Property.findOneAndUpdate(
      { _id: propertyId, ownerId: req.user.userId },
      {
        $set: {
          isArchived,
          archivedAt: isArchived ? new Date() : null,
        },
      },
      { new: true, runValidators: true },
    );
    if (!property) {
      return res.status(404).json({ message: "Property not found." });
    }

    return res.status(200).json({
      success: true,
      property: serializeMarketplaceProperty(property),
    });
  } catch (error) {
    logger.error(
      isArchived
        ? "Marketplace property archive failed"
        : "Marketplace property restore failed",
      { message: error.message, propertyId, userId: req.user?.userId },
    );
    return res.status(500).json({
      message: isArchived
        ? "Unable to archive this property."
        : "Unable to restore this property.",
    });
  }
};

const archiveMarketplaceProperty = (req, res) =>
  setMarketplacePropertyArchived(req, res, true);

const unarchiveMarketplaceProperty = (req, res) =>
  setMarketplacePropertyArchived(req, res, false);

const updateMarketplaceProperty = async (req, res) => {
  try {
    const result = await withNotificationTransaction(async (session, beginTransaction) => {
    const property = await withSession(Property.findOne({
      _id: req.params.propertyId,
      ownerId: req.user.userId,
    }), session);
    if (!property) {
      return res.status(404).json({ message: "Property not found." });
    }
    const propertyWasApproved = property.moderationStatus === "approved";
    let payload = req.body?.payload ?? req.body ?? {};
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        return res.status(400).json({ message: "The property payload is invalid." });
      }
    }
    payload = payload || req.body || {};
    const propertyUpdates = payload.property || payload;
    const listingUpdates = payload.listing || {};
    const allowedListingFields = [
      "purpose",
      "price",
      "currency",
      "billingPeriod",
      "serviceFee",
      "negotiable",
      "availableFrom",
    ];
    const listingUpdate = {};
    allowedListingFields.forEach((field) => {
      if (listingUpdates[field] !== undefined) {
        listingUpdate[field] = listingUpdates[field];
      }
    });
    const listingsWereChanged =
      Object.keys(propertyUpdates).length > 0 ||
      Object.keys(listingUpdate).length > 0;
    if (listingUpdate.currency !== undefined) {
      if (typeof listingUpdate.currency !== "string") {
        return res.status(400).json({ message: "Please choose a supported currency." });
      }
      listingUpdate.currency = listingUpdate.currency.trim().toUpperCase();
      if (!SUPPORTED_CURRENCIES.includes(listingUpdate.currency)) {
        return res.status(400).json({ message: "Please choose a supported currency." });
      }
    }
    if (
      listingUpdate.price !== undefined &&
      (!Number.isFinite(Number(listingUpdate.price)) ||
        Number(listingUpdate.price) < 0)
    ) {
      return res.status(400).json({ message: "Listing price must not be negative." });
    }
    if (
      listingUpdate.serviceFee !== undefined &&
      listingUpdate.serviceFee !== null &&
      (!Number.isFinite(Number(listingUpdate.serviceFee)) ||
        Number(listingUpdate.serviceFee) < 0)
    ) {
      return res.status(400).json({ message: "Service fee must not be negative." });
    }
    if (
      listingUpdate.purpose !== undefined &&
      !["rent", "sale"].includes(listingUpdate.purpose)
    ) {
      return res.status(400).json({ message: "Please choose a valid listing purpose." });
    }
    const listingId = payload.listingId;
    if (Object.keys(listingUpdate).length) {
      if (!mongoose.isValidObjectId(listingId)) {
        return res.status(400).json({ message: "A valid listingId is required." });
      }
      const existingListing = await withSession(Listing.findOne({
        _id: listingId,
        propertyId: property._id,
      }), session);
      if (!existingListing) {
        return res.status(404).json({ message: "Listing not found for this property." });
      }
    }
    const stringFields = [
      "name",
      "address",
      "city",
      "country",
      "category",
      "estate",
      "propertyType",
      "description",
    ];
    for (const field of stringFields) {
      if (
        propertyUpdates[field] !== undefined &&
        typeof propertyUpdates[field] !== "string"
      ) {
        return res.status(400).json({ message: `${field} must be a string.` });
      }
    }
    const allowedPropertyFields = stringFields;
    allowedPropertyFields.forEach((field) => {
      if (propertyUpdates[field] !== undefined) {
        property[field] = propertyUpdates[field].trim();
      }
    });
    if (propertyUpdates.location !== undefined) {
      const { lat, lng } = propertyUpdates.location || {};
      if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) {
        return res.status(400).json({ message: "A valid property location is required." });
      }
      property.location = { lat: Number(lat), lng: Number(lng) };
    }
    for (const field of ["features", "specifications", "units", "images"]) {
      if (
        propertyUpdates[field] !== undefined &&
        !Array.isArray(propertyUpdates[field])
      ) {
        return res.status(400).json({ message: `${field} must be a list.` });
      }
    }
    if (
      payload.primaryImageIndex !== undefined &&
      propertyUpdates.images === undefined
    ) {
      return res.status(400).json({
        message: "A property image list is required to set the primary image.",
      });
    }
    if (
      propertyUpdates.images !== undefined &&
      !isValidPrimaryImageIndex(
        payload.primaryImageIndex,
        propertyUpdates.images.length,
      )
    ) {
      return res.status(400).json({ message: "Choose a valid primary property image." });
    }
    if (
      propertyUpdates.policies !== undefined &&
      (!propertyUpdates.policies ||
        typeof propertyUpdates.policies !== "object" ||
        Array.isArray(propertyUpdates.policies))
    ) {
      return res.status(400).json({ message: "Property policies are invalid." });
    }
    if (propertyUpdates.features !== undefined) {
      property.features = propertyUpdates.features;
    }
    if (propertyUpdates.specifications !== undefined) {
      property.specifications = propertyUpdates.specifications;
    }
    if (propertyUpdates.policies !== undefined) {
      property.policies = propertyUpdates.policies;
    }
    if (propertyUpdates.units !== undefined) {
      const unitValidationError = validateUnitList(
        propertyUpdates.units,
        Number.POSITIVE_INFINITY,
      );
      if (unitValidationError) {
        return res.status(400).json({ message: unitValidationError });
      }
      const existingUnitIds = new Set(
        property.units.map((unit) => String(unit._id ?? unit.id)),
      );
      const submittedUnitIds = propertyUpdates.units
        .map((unit) => unit?._id ?? unit?.id)
        .filter((id) => id !== undefined && id !== null)
        .map(String);
      if (new Set(submittedUnitIds).size !== submittedUnitIds.length) {
        return res.status(400).json({
          message: "The unit list contains duplicate unit ids.",
        });
      }
      const addedUnitCount = propertyUpdates.units.filter(
        (unit) =>
          !existingUnitIds.has(String(unit?._id ?? unit?.id ?? "")),
      ).length;
      if (addedUnitCount > MAX_UNITS_PER_REQUEST) {
        return res.status(400).json({
          message: `A maximum of ${MAX_UNITS_PER_REQUEST} units can be added at once.`,
        });
      }
      const files = req.files || [];
      property.units = await normalizePropertyUnits(
        propertyUpdates.units,
        files,
        property.units,
        true,
      );
      await updateAvailableUnitCount(property, listingUpdate.purpose, session);
      property.customizeUnits = property.units.length > 1;
    }
    if (
      listingUpdate.purpose !== undefined &&
      propertyUpdates.units === undefined
    ) {
      await updateAvailableUnitCount(property, listingUpdate.purpose, session);
    }
    if (propertyUpdates.images !== undefined) {
      const previousPrimaryImagePublicId = property.primaryImagePublicId;
      const images = await persistImages(
        propertyUpdates.images,
        req.files || [],
        true,
      );
      property.images = images;
      property.primaryImagePublicId = resolvePrimaryImagePublicId(
        images,
        payload.primaryImageIndex,
        previousPrimaryImagePublicId,
      );
    }
    if (listingUpdate.serviceFee !== undefined) {
      listingUpdate.serviceFee =
        listingUpdate.serviceFee === null
          ? null
          : Number(listingUpdate.serviceFee);
      property.serviceFee = listingUpdate.serviceFee;
    }
    await beginTransaction();
    if (property.updatedAt || Number.isInteger(property.__v)) {
      const unchangedProperty = await withSession(Property.findOne({
        _id: property._id,
        ownerId: req.user.userId,
        updatedAt: property.updatedAt,
        __v: property.__v,
      }), session);
      if (!unchangedProperty) {
        const error = new Error("The property changed while it was being edited. Please reload and try again.");
        error.status = 409;
        throw error;
      }
    }
    await property.save({ session });

    if (listingUpdate.price !== undefined) {
      listingUpdate.price = Number(listingUpdate.price);
      property.price_per_unit = listingUpdate.price;
      await property.save({ session });
    }
    if (Object.keys(listingUpdate).length) {
      const updatedListing = await Listing.findOneAndUpdate(
        { _id: listingId, propertyId: property._id },
        { $set: listingUpdate },
        { new: true, runValidators: true, session },
      );
      if (!updatedListing) {
        const error = new Error("Listing not found for this property.");
        error.status = 404;
        throw error;
      }
    }

    const updated = await withSession(
      Property.findById(property._id),
      session,
    ).populate("listings");
    if (propertyWasApproved && listingsWereChanged) {
      const occurredAt = updated.updatedAt || new Date();
      await enqueueNotificationEvent(session, {
        eventKey: `property-updated:${String(property._id)}:${occurredAt.getTime()}`,
        type: "property_updated",
        payload: {
          property: {
            _id: updated._id,
            ownerId: updated.ownerId,
            name: updated.name,
            updatedAt: updated.updatedAt,
          },
          occurredAt,
        },
      });
    }
    return {
      success: true,
      property: serializeMarketplaceProperty(updated),
    };
    }, req.app, { deferStart: true });
    if (result?.success) return res.status(200).json(result);
    return result;
  } catch (error) {
    logger.error("Marketplace property update failed", {
      message: error.message,
      propertyId: req.params.propertyId,
    });
    if (error.status) return res.status(error.status).json({ message: error.message });
    return res.status(500).json({ message: "Unable to update marketplace property." });
  }
};

const bulkUpdateMarketplaceUnits = async (req, res) => {
  const { propertyId } = req.params;
  const payload = req.body?.payload ?? req.body ?? {};
  const { unitIds, occupancyStatus, availabilityStatus } = payload;

  if (!mongoose.isValidObjectId(propertyId)) {
    return res.status(400).json({ message: "A valid property id is required." });
  }
  if (
    !Array.isArray(unitIds) ||
    unitIds.length === 0 ||
    unitIds.length > MAX_UNITS_PER_REQUEST ||
    unitIds.some((id) => !mongoose.isValidObjectId(id))
  ) {
    return res.status(400).json({
      message: `Select between 1 and ${MAX_UNITS_PER_REQUEST} valid units.`,
    });
  }
  if (new Set(unitIds.map(String)).size !== unitIds.length) {
    return res.status(400).json({ message: "The unit selection contains duplicates." });
  }
  if (
    occupancyStatus === undefined &&
    availabilityStatus === undefined
  ) {
    return res.status(400).json({ message: "Choose a unit status to update." });
  }
  if (
    occupancyStatus !== undefined &&
    !OCCUPANCY_STATUSES.has(occupancyStatus)
  ) {
    return res.status(400).json({ message: "Choose a valid occupancy status." });
  }
  if (
    availabilityStatus !== undefined &&
    !AVAILABILITY_STATUSES.has(availabilityStatus)
  ) {
    return res.status(400).json({ message: "Choose a valid availability status." });
  }

  try {
    const property = await findOwnedProperty(propertyId, req.user.userId);
    if (!property) {
      return res.status(404).json({ message: "Property not found." });
    }
    const units = unitIds.map((unitId) => findPropertyUnit(property, unitId));
    if (units.some((unit) => !unit)) {
      return res.status(404).json({ message: "One or more units were not found." });
    }
    if (units.some(isArchivedUnit)) {
      return res.status(409).json({
        message: "Restore archived units before changing their status.",
      });
    }

    units.forEach((unit) => {
      if (occupancyStatus !== undefined) {
        unit.occupancyStatus = occupancyStatus;
      }
      if (availabilityStatus !== undefined) {
        unit.availabilityStatus = availabilityStatus;
        unit.isAvailable = availabilityStatus === "available";
      }
    });
    await updateAvailableUnitCount(property);
    await property.save();

    return res.status(200).json({
      success: true,
      updatedUnitIds: units.map((unit) => String(unit._id)),
      property: serializeMarketplaceProperty(property),
    });
  } catch (error) {
    logger.error("Marketplace unit bulk update failed", {
      message: error.message,
      propertyId,
      userId: req.user?.userId,
    });
    return res.status(500).json({ message: "Unable to update selected units." });
  }
};

const setMarketplaceUnitArchived = async (req, res, isArchived) => {
  const { propertyId, unitId } = req.params;
  if (
    !mongoose.isValidObjectId(propertyId) ||
    !mongoose.isValidObjectId(unitId)
  ) {
    return res.status(400).json({ message: "Valid property and unit ids are required." });
  }

  try {
    const property = await findOwnedProperty(propertyId, req.user.userId);
    if (!property) {
      return res.status(404).json({ message: "Property not found." });
    }
    const unit = findPropertyUnit(property, unitId);
    if (!unit) {
      return res.status(404).json({ message: "Unit not found." });
    }

    unit.isArchived = isArchived;
    unit.archivedAt = isArchived ? new Date() : null;
    await updateAvailableUnitCount(property);
    await property.save();

    return res.status(200).json({
      success: true,
      property: serializeMarketplaceProperty(property),
    });
  } catch (error) {
    logger.error(
      isArchived
        ? "Marketplace unit archive failed"
        : "Marketplace unit restore failed",
      { message: error.message, propertyId, unitId, userId: req.user?.userId },
    );
    return res.status(500).json({
      message: isArchived
        ? "Unable to archive this unit."
        : "Unable to restore this unit.",
    });
  }
};

const archiveMarketplaceUnit = (req, res) =>
  setMarketplaceUnitArchived(req, res, true);

const restoreMarketplaceUnit = (req, res) =>
  setMarketplaceUnitArchived(req, res, false);

const updateMarketplaceUnitImages = async (req, res) => {
  const { propertyId, unitId } = req.params;
  if (
    !mongoose.isValidObjectId(propertyId) ||
    !mongoose.isValidObjectId(unitId)
  ) {
    return res.status(400).json({ message: "Valid property and unit ids are required." });
  }

  let payload = req.body?.payload ?? req.body ?? {};
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return res.status(400).json({ message: "The unit image payload is invalid." });
    }
  }
  const images = payload?.images;
  if (!Array.isArray(images) || images.length > 5) {
    return res.status(400).json({
      message: "A unit can have no more than five images.",
    });
  }
  const files = req.files || [];
  if (
    images.some((image) => {
      if (image?.uploadIndex !== undefined) {
        const uploadIndex = Number(image.uploadIndex);
        return (
          !Number.isInteger(uploadIndex) ||
          uploadIndex < 0 ||
          uploadIndex >= files.length
        );
      }
      return (
        typeof image?.url !== "string" ||
        (image?.publicId !== undefined &&
          typeof image.publicId !== "string")
      );
    })
  ) {
    return res.status(400).json({ message: "Each unit image must be uploaded or already saved." });
  }

  try {
    const property = await findOwnedProperty(propertyId, req.user.userId);
    if (!property) {
      return res.status(404).json({ message: "Property not found." });
    }
    const unit = findPropertyUnit(property, unitId);
    if (!unit) {
      return res.status(404).json({ message: "Unit not found." });
    }
    if (isArchivedUnit(unit)) {
      return res.status(409).json({
        message: "Restore this unit before changing its images.",
      });
    }

    const existingImages = new Set(
      (unit.images ?? []).map((image) => `${image.url}|${image.publicId}`),
    );
    if (
      images.some(
        (image) =>
          image.uploadIndex === undefined &&
          !existingImages.has(`${image.url}|${image.publicId}`),
      )
    ) {
      return res.status(400).json({
        message: "Only existing unit images can be retained.",
      });
    }

    unit.images = await persistImages(images, files, true);
    await property.save();
    return res.status(200).json({
      success: true,
      unit,
    });
  } catch (error) {
    logger.error("Marketplace unit image update failed", {
      message: error.message,
      propertyId,
      unitId,
      userId: req.user?.userId,
    });
    return res.status(500).json({ message: "Unable to update unit images." });
  }
};

const deleteMarketplaceProperty = async (req, res) => {
  try {
    const { propertyId } = req.params;
    const { currentPassword } = req.body || {};

    if (!mongoose.isValidObjectId(propertyId)) {
      return res.status(400).json({ message: "A valid property id is required." });
    }
    if (typeof currentPassword !== "string" || !currentPassword) {
      return res.status(400).json({ message: "Your current password is required." });
    }

    const user = await Users.findById(req.user.userId).select("+password");
    if (!user) {
      return res.status(404).json({ message: "User not found." });
    }
    if (!(await bcrypt.compare(currentPassword, user.password))) {
      return res.status(403).json({ message: "Current password is incorrect." });
    }

    const result = await withNotificationTransaction(async (session) => {
      const property = await withSession(
        Property.findOne({
          _id: propertyId,
          ownerId: req.user.userId,
        }),
        session,
      );
      if (!property) {
        return res.status(404).json({ message: "Property not found." });
      }

      const listingDeleteResult = await withSession(
        Listing.deleteMany({ propertyId: property._id }),
        session,
      );
      await withSession(
        Users.updateMany(
          { saved: property._id },
          { $pull: { saved: property._id } },
        ),
        session,
      );
      await withSession(Property.deleteOne({ _id: property._id }), session);
      return { deletedListings: listingDeleteResult.deletedCount || 0 };
    }, req.app);
    if (result === res) return res;

    return res.status(200).json({
      success: true,
      message: "Property deleted successfully.",
      deletedListings: result.deletedListings,
    });
  } catch (error) {
    logger.error("Marketplace property delete failed", {
      message: error.message,
      propertyId: req.params.propertyId,
    });
    return res.status(500).json({ message: "Unable to delete marketplace property." });
  }
};

exports.createProperty = async (req, res) => {
  try {
    const data = req.body || {};
    const findExisting = await Property.findOne({
      name: data.name,
      location: data.location,
    });

    if (findExisting) {
      return res.status(400).json({
        message: "Another property with this name or Location already exists!",
      });
    }

    const newProperty = new Property({ ...data });

    await newProperty.save();

    const newStructure = {
      ...newProperty,
      id: newProperty._id,
    };

    res.status(201).json({
      success: "ok",
      messages: "New Property profile has been created",
      property: newStructure,
    });
  } catch (err) {
    console.log(err);
    res.status(500).json({
      message: `Failed to create property profile for ${req.body.name}`,
    });
  }
};

exports.getAllProperties = async (req, res) => {
  try {
    const getAllListings = await Property.find({ listings: { $exists: true } })
      .populate("listings")
      .lean();
  } catch (err) {
    console.log(err);
    res.status(500).json({ message: "Failed to get property profiles!" });
  }
};

module.exports = {
  createMarketplaceProperty,
  getMarketplaceProperties,
  getMarketplacePropertiesForReview,
  moderateMarketplaceProperty,
  archiveMarketplaceProperty,
  unarchiveMarketplaceProperty,
  updateMarketplaceProperty,
  bulkUpdateMarketplaceUnits,
  archiveMarketplaceUnit,
  restoreMarketplaceUnit,
  updateMarketplaceUnitImages,
  deleteMarketplaceProperty,
};
