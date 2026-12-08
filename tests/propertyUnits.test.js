const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const {
  bulkUpdateMarketplaceUnits,
  archiveMarketplaceUnit,
  restoreMarketplaceUnit,
} = require("../controllers/propertyController");
const Property = require("../models/property");
const Listing = require("../models/listing");
const {
  getUnitCounts,
  isUnitAvailableForPurpose,
  normalizeUnit,
  validateUnitList,
} = require("../utils/propertyUnits");

const response = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("legacy availability is preserved without inferring occupancy", () => {
  assert.deepEqual(
    normalizeUnit({ unitNumber: "A1", unitType: "Retail", isAvailable: false }),
    {
      unitNumber: "A1",
      unitType: "Retail",
      isAvailable: false,
      floor: "",
      occupancyStatus: "unknown",
      availabilityStatus: "unavailable",
      isArchived: false,
      archivedAt: null,
    },
  );
});

test("availability counts treat occupied units differently for rent and sale", () => {
  const units = [
    { availabilityStatus: "available", occupancyStatus: "vacant" },
    { availabilityStatus: "available", occupancyStatus: "occupied" },
    { availabilityStatus: "unavailable", occupancyStatus: "vacant" },
    {
      availabilityStatus: "available",
      occupancyStatus: "vacant",
      isArchived: true,
    },
  ];

  assert.deepEqual(getUnitCounts(units, "rent"), { total: 3, available: 1 });
  assert.deepEqual(getUnitCounts(units, "sale"), { total: 3, available: 2 });
  assert.equal(isUnitAvailableForPurpose(units[1], "sale"), true);
  assert.equal(isUnitAvailableForPurpose(units[1], "rent"), false);
});

test("unit list validation rejects duplicate numbers and batches over the limit", () => {
  const unit = { unitNumber: "A1", unitType: "Retail" };

  assert.match(
    validateUnitList([unit, { ...unit, unitNumber: " a1 " }]),
    /duplicated/i,
  );
  assert.match(validateUnitList(Array(501).fill(unit)), /maximum of 500/i);
});

test("owner bulk update changes selected unit state and refreshes the count", async () => {
  const originalFindOne = Property.findOne;
  const originalListingFindOne = Listing.findOne;
  const propertyId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId().toString();
  const unitId = new mongoose.Types.ObjectId();
  const unit = {
    _id: unitId,
    unitNumber: "G-01",
    unitType: "Retail",
    availabilityStatus: "available",
    occupancyStatus: "unknown",
    isAvailable: true,
    isArchived: false,
    archivedAt: null,
  };
  const property = {
    _id: propertyId,
    units: [unit],
    save: async () => {},
    toJSON() {
      return { _id: this._id, units: this.units, units_available: this.units_available };
    },
  };
  let lookupFilter;
  Property.findOne = async (filter) => {
    lookupFilter = filter;
    return property;
  };
  Listing.findOne = async () => ({ purpose: "rent" });

  try {
    const res = response();
    await bulkUpdateMarketplaceUnits(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: ownerId },
        body: {
          unitIds: [unitId.toString()],
          occupancyStatus: "occupied",
        },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(lookupFilter, { _id: propertyId.toString(), ownerId });
    assert.equal(unit.occupancyStatus, "occupied");
    assert.equal(property.units_available, 0);
    assert.deepEqual(res.body.updatedUnitIds, [unitId.toString()]);
  } finally {
    Property.findOne = originalFindOne;
    Listing.findOne = originalListingFindOne;
  }
});

test("unit archive and restore preserve the record and change active availability", async () => {
  const originalFindOne = Property.findOne;
  const originalListingFindOne = Listing.findOne;
  const propertyId = new mongoose.Types.ObjectId();
  const unitId = new mongoose.Types.ObjectId();
  const unit = {
    _id: unitId,
    unitNumber: "1-01",
    unitType: "Apartment",
    availabilityStatus: "available",
    occupancyStatus: "vacant",
    isAvailable: true,
    isArchived: false,
    archivedAt: null,
  };
  const property = {
    _id: propertyId,
    units: [unit],
    save: async () => {},
    toJSON() {
      return { _id: this._id, units: this.units, units_available: this.units_available };
    },
  };
  Property.findOne = async () => property;
  Listing.findOne = async () => ({ purpose: "rent" });

  try {
    const archiveResponse = response();
    await archiveMarketplaceUnit(
      {
        params: { propertyId: propertyId.toString(), unitId: unitId.toString() },
        user: { userId: "owner-id" },
      },
      archiveResponse,
    );
    assert.equal(archiveResponse.statusCode, 200);
    assert.equal(unit.isArchived, true);
    assert.equal(property.units_available, 0);

    const restoreResponse = response();
    await restoreMarketplaceUnit(
      {
        params: { propertyId: propertyId.toString(), unitId: unitId.toString() },
        user: { userId: "owner-id" },
      },
      restoreResponse,
    );
    assert.equal(restoreResponse.statusCode, 200);
    assert.equal(unit.isArchived, false);
    assert.equal(property.units_available, 1);
  } finally {
    Property.findOne = originalFindOne;
    Listing.findOne = originalListingFindOne;
  }
});

