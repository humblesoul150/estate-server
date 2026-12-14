const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const {
  archiveMarketplaceProperty,
  deleteMarketplaceProperty,
  getMarketplaceProperties,
  unarchiveMarketplaceProperty,
} = require("../controllers/propertyController");
const Property = require("../models/property");
const Listing = require("../models/listing");
const Users = require("../models/user");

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

test("archive and restore only update the authenticated owner's property state", async () => {
  const originalFindOneAndUpdate = Property.findOneAndUpdate;
  const ownerId = new mongoose.Types.ObjectId().toString();
  const propertyId = new mongoose.Types.ObjectId().toString();
  let filter;
  let update;
  let options;
  Property.findOneAndUpdate = async (queryFilter, queryUpdate, queryOptions) => {
    filter = queryFilter;
    update = queryUpdate;
    options = queryOptions;
    return {
      toJSON: () => ({ _id: propertyId, ...queryUpdate.$set }),
    };
  };

  try {
    for (const [handler, isArchived] of [
      [archiveMarketplaceProperty, true],
      [unarchiveMarketplaceProperty, false],
    ]) {
      const res = response();
      await handler(
        {
          params: { propertyId },
          user: { userId: ownerId },
        },
        res,
      );

      assert.equal(res.statusCode, 200);
      assert.deepEqual(filter, { _id: propertyId, ownerId });
      assert.equal(update.$set.isArchived, isArchived);
      assert.equal(
        isArchived ? update.$set.archivedAt instanceof Date : update.$set.archivedAt,
        isArchived ? true : null,
      );
      assert.deepEqual(options, { new: true, runValidators: true });
      assert.equal(res.body.property.isArchived, isArchived);
    }
  } finally {
    Property.findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test("archiving returns not found for a property owned by another user", async () => {
  const originalFindOneAndUpdate = Property.findOneAndUpdate;
  const ownerId = new mongoose.Types.ObjectId().toString();
  const propertyId = new mongoose.Types.ObjectId().toString();
  let filter;
  Property.findOneAndUpdate = async (queryFilter) => {
    filter = queryFilter;
    return null;
  };

  try {
    const res = response();
    await archiveMarketplaceProperty(
      {
        params: { propertyId },
        user: { userId: ownerId },
      },
      res,
    );

    assert.equal(res.statusCode, 404);
    assert.deepEqual(filter, { _id: propertyId, ownerId });
  } finally {
    Property.findOneAndUpdate = originalFindOneAndUpdate;
  }
});

test("public marketplace query excludes archived properties", async () => {
  const originalFind = Property.find;
  let queryFilter;
  const query = {
    populate() {
      return this;
    },
    sort: async () => [],
  };
  Property.find = (filter) => {
    queryFilter = filter;
    return query;
  };

  try {
    const res = response();
    await getMarketplaceProperties({}, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(queryFilter, {
      moderationStatus: "approved",
      isArchived: { $ne: true },
    });
    assert.deepEqual(res.body.properties, []);
  } finally {
    Property.find = originalFind;
  }
});

test("public marketplace serializes published properties once", async () => {
  const originalFind = Property.find;
  let serializationCount = 0;
  const propertyDocument = {
    listings: [{ purpose: "rent", status: "published" }],
    toJSON() {
      serializationCount += 1;
      return {
        _id: "published-property",
        ownerId: "published-owner",
        listings: this.listings,
        units: [],
      };
    },
  };
  const query = {
    populate() {
      return this;
    },
    sort: async () => [propertyDocument],
  };
  Property.find = () => query;

  try {
    const res = response();
    await getMarketplaceProperties({}, res);

    assert.equal(res.statusCode, 200);
    assert.equal(serializationCount, 1);
    assert.equal(res.body.properties.length, 1);
    assert.equal(res.body.properties[0]._id, "published-property");
    assert.equal(res.body.properties[0].ownerId, "published-owner");
    assert.deepEqual(res.body.properties[0].listings, propertyDocument.listings);
  } finally {
    Property.find = originalFind;
  }
});

test("deleting a property removes saved references in the same transaction", async () => {
  const originals = {
    startSession: mongoose.startSession,
    comparePassword: bcrypt.compare,
    findUser: Users.findById,
    findProperty: Property.findOne,
    deleteListings: Listing.deleteMany,
    deleteProperty: Property.deleteOne,
    updateSavedUsers: Users.updateMany,
  };
  const userId = new mongoose.Types.ObjectId();
  const propertyId = new mongoose.Types.ObjectId();
  const calls = [];
  let transactionActive = false;
  mongoose.startSession = async () => ({
    startTransaction() {
      transactionActive = true;
    },
    inTransaction() {
      return transactionActive;
    },
    async commitTransaction() {
      transactionActive = false;
    },
    async abortTransaction() {
      transactionActive = false;
    },
    async endSession() {},
  });
  bcrypt.compare = async () => true;
  Users.findById = () => ({
    select: async () => ({ password: "hashed-password" }),
  });
  Property.findOne = async () => ({ _id: propertyId });
  Listing.deleteMany = async (filter) => {
    calls.push(["deleteListings", filter]);
    return { deletedCount: 2 };
  };
  Users.updateMany = async (filter, update) => {
    calls.push(["removeSavedReferences", filter, update]);
  };
  Property.deleteOne = async (filter) => {
    calls.push(["deleteProperty", filter]);
  };

  try {
    const res = response();
    await deleteMarketplaceProperty(
      {
        params: { propertyId: String(propertyId) },
        body: { currentPassword: "password" },
        user: { userId: String(userId) },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls, [
      ["deleteListings", { propertyId }],
      ["removeSavedReferences", { saved: propertyId }, { $pull: { saved: propertyId } }],
      ["deleteProperty", { _id: propertyId }],
    ]);
  } finally {
    mongoose.startSession = originals.startSession;
    bcrypt.compare = originals.comparePassword;
    Users.findById = originals.findUser;
    Property.findOne = originals.findProperty;
    Listing.deleteMany = originals.deleteListings;
    Property.deleteOne = originals.deleteProperty;
    Users.updateMany = originals.updateSavedUsers;
  }
});
