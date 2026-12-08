const path = require("node:path");
require("dotenv").config({ path: path.resolve(__dirname, "..", ".env") });

const mongoose = require("mongoose");
const Property = require("../models/property");
const Listing = require("../models/listing");
const User = require("../models/user");
const SUPPORTED_CURRENCIES = require("../utils/currencies");
const { validateUnitList } = require("../utils/propertyUnits");
const dataset = require("./data/demo-property-profiles.json");

const DEMO_MODERATION_REASON =
  "DEMO ONLY: fictional, unverified data. Replace with owner-verified details before approval.";

const readOption = (name) => {
  const prefix = `--${name}=`;
  const argument = process.argv.find((value) => value.startsWith(prefix));
  return argument?.slice(prefix.length);
};

const getOwnerId = (ownerKey, ownerIds) => {
  const ownerId = ownerIds[ownerKey];
  if (!ownerId) {
    throw new Error(`Unknown owner key in dataset: ${ownerKey}`);
  }
  return ownerId;
};

const createUnits = (record) => {
  const template = record.unitTemplate;
  const unitCount = template.count;

  if (!Number.isInteger(unitCount) || unitCount < 1 || unitCount > 500) {
    throw new Error(`Invalid unit count for "${record.name}".`);
  }

  const units = Array.from({ length: unitCount }, (_unused, index) => {
    const blockSize = template.unitsPerBlock ?? template.priceTierSize ?? 80;
    const floor =
      template.floorMode === "block"
        ? `Block ${String.fromCharCode(65 + Math.floor(index / blockSize))}`
        : template.floorMode === "floor"
          ? `Floor ${Math.floor(index / (template.unitsPerFloor ?? 1)) + 1}`
          : "";
    const priceTierSize = template.priceTierSize ?? 1;
    const unitPrice =
      template.unitPrice +
      Math.floor(index / priceTierSize) * (template.priceIncrement ?? 0);

    return {
      floor,
      unitNumber: `${template.prefix}-${String(index + 1).padStart(3, "0")}`,
      unitType: template.type,
      description: "DEMO ONLY: fictional unit; verify before approval.",
      ...(record.purpose === "rent" ? { rent: unitPrice } : {}),
      price: unitPrice,
      currency: dataset.currency,
      billingPeriod: record.billingPeriod,
      occupancyStatus: "vacant",
      availabilityStatus: "available",
      isAvailable: true,
      isArchived: false,
      archivedAt: null,
      specifications: [],
      images: [],
    };
  });

  const validationError = validateUnitList(units);
  if (validationError) {
    throw new Error(`Invalid units for "${record.name}": ${validationError}`);
  }

  return units;
};

const buildDocuments = (ownerIds) =>
  dataset.records.map((record) => {
    if (!["rent", "sale"].includes(record.purpose)) {
      throw new Error(`Invalid listing purpose for "${record.name}".`);
    }
    if (!SUPPORTED_CURRENCIES.includes(dataset.currency)) {
      throw new Error(`Unsupported dataset currency: ${dataset.currency}`);
    }
    if (!Number.isFinite(record.price) || record.price < 0) {
      throw new Error(`Invalid price for "${record.name}".`);
    }

    const units = createUnits(record);
    const ownerId = getOwnerId(record.ownerKey, ownerIds);

    return {
      ownerId,
      property: {
        name: record.name,
        address: record.address,
        city: record.city,
        country: "Uganda",
        category: record.category,
        estate: record.estate,
        propertyType: record.propertyType,
        description: record.description,
        location: record.location,
        images: [],
        features: [],
        specifications: record.specifications,
        policies: {
          other: [
            {
              title: "Demo data",
              body: "Fictional sample; replace with verified owner details before approval.",
            },
          ],
        },
        units,
        units_available: units.length,
        customizeUnits: units.length > 1,
        price_per_unit: record.price,
        moderationStatus: "pending",
        moderationReason: DEMO_MODERATION_REASON,
        isArchived: false,
        archivedAt: null,
        ownerId,
      },
      listing: {
        purpose: record.purpose,
        status: "draft",
        price: record.price,
        currency: dataset.currency,
        billingPeriod: record.billingPeriod,
        negotiable: false,
      },
    };
  });

const main = async () => {
  const ownerIds = {
    owner1: readOption("owner1"),
    owner2: readOption("owner2"),
  };
  const apply = process.argv.includes("--apply");
  const suppliedOwners = Object.values(ownerIds);

  if (
    suppliedOwners.some((ownerId) => !mongoose.isValidObjectId(ownerId)) ||
    String(ownerIds.owner1) === String(ownerIds.owner2)
  ) {
    throw new Error(
      "Usage: node scripts/seed-demo-properties.js --owner1=<id> --owner2=<id> [--apply]",
    );
  }
  if (!process.env.DB_URL) {
    throw new Error("DB_URL is not configured in the backend environment.");
  }

  const documents = buildDocuments(ownerIds);
  await mongoose.connect(process.env.DB_URL);

  try {
    const users = await User.find({
      _id: { $in: suppliedOwners.map((id) => new mongoose.Types.ObjectId(id)) },
    })
      .select("_id role")
      .lean();
    const usersById = new Map(users.map((user) => [String(user._id), user]));
    const eligibleRoles = new Set(["admin", "landlord", "propertyManager"]);

    for (const ownerId of suppliedOwners) {
      const owner = usersById.get(String(ownerId));
      if (!owner) {
        throw new Error("One or both owner accounts could not be found.");
      }
      if (!eligibleRoles.has(owner.role)) {
        throw new Error(
          "Both accounts must have an admin, landlord, or propertyManager role.",
        );
      }
    }

    const duplicates = await Property.find({
      $or: documents.map(({ ownerId, property }) => ({
        ownerId,
        name: property.name,
      })),
    })
      .select("_id")
      .lean();
    if (duplicates.length) {
      throw new Error(
        "Matching demo properties already exist; refusing to create duplicates.",
      );
    }

    const unitCount = documents.reduce(
      (total, document) => total + document.property.units.length,
      0,
    );
    console.log(
      `${apply ? "Applying" : "Dry run"}: ${documents.length} demo properties, ${documents.length} draft listings, ${unitCount} units. All properties will remain pending and unpublished.`,
    );

    if (!apply) {
      console.log("No database records were written. Re-run with --apply to write.");
      return;
    }

    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        for (const document of documents) {
          const [property] = await Property.create(
            [document.property],
            { session },
          );
          await Listing.create(
            [{ ...document.listing, propertyId: property._id }],
            { session },
          );
        }
      });
    } finally {
      await session.endSession();
    }

    console.log(
      `Created ${documents.length} demo properties and draft listings. They remain pending and are not public.`,
    );
  } finally {
    await mongoose.disconnect();
  }
};

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
