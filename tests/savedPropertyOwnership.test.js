const assert = require("node:assert/strict");
const { after, test } = require("node:test");
const mongoose = require("mongoose");
const {
  getSavedProperties,
  saveProperty,
  toggleSavedProperty,
  unsaveProperty,
} = require("../controllers/userController");
const Properties = require("../models/property");
const Users = require("../models/user");
const NotificationOutboxEvent = require("../models/notificationOutboxEvent");
after(require("./helpers/mockNotificationTransactions")());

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

test("users cannot save their own properties", async () => {
  const originals = {
    findProperty: Properties.findById,
    findUser: Users.findById,
  };
  const userId = new mongoose.Types.ObjectId();
  const propertyId = new mongoose.Types.ObjectId();
  let userLookups = 0;
  Properties.findById = async () => ({ ownerId: userId });
  Users.findById = async () => {
    userLookups += 1;
    return { saved: [], save: async () => {} };
  };

  try {
    const res = response();
    await toggleSavedProperty(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: userId.toString() },
      },
      res,
    );

    assert.equal(res.statusCode, 403);
    assert.equal(userLookups, 0);
    assert.deepEqual(res.body, {
      message: "You cannot save your own property",
    });
  } finally {
    Properties.findById = originals.findProperty;
    Users.findById = originals.findUser;
  }
});

test("explicit save and unsave requests are idempotent", async () => {
  const originals = {
    findProperty: Properties.findById,
    findUser: Users.findById,
    createNotification: NotificationOutboxEvent.create,
  };
  const userId = new mongoose.Types.ObjectId();
  const propertyId = new mongoose.Types.ObjectId();
  const saved = [];
  saved.addToSet = (id) => {
    if (!saved.some((current) => String(current) === String(id))) {
      saved.push(id);
    }
  };
  saved.pull = (id) => {
    const index = saved.findIndex((current) => String(current) === String(id));
    if (index >= 0) saved.splice(index, 1);
  };

  let saveCalls = 0;
  let notificationCalls = 0;
  Properties.findById = async () => ({
    _id: propertyId,
    ownerId: new mongoose.Types.ObjectId(),
  });
  Users.findById = async () => ({
    _id: userId,
    saved,
    updatedAt: new Date(),
    save: async () => {
      saveCalls += 1;
    },
  });
  NotificationOutboxEvent.create = async (documents) => {
    notificationCalls += 1;
    return documents.map((document) => ({
      _id: new mongoose.Types.ObjectId(),
      ...document,
    }));
  };

  try {
    const saveResponse = response();
    await saveProperty(
      {
        params: { propertyId: String(propertyId) },
        user: { userId: String(userId) },
      },
      saveResponse,
    );
    await saveProperty(
      {
        params: { propertyId: String(propertyId) },
        user: { userId: String(userId) },
      },
      response(),
    );

    assert.equal(saveResponse.statusCode, 200);
    assert.equal(saveResponse.body.saved, true);
    assert.equal(saved.length, 1);
    assert.equal(saveCalls, 1);
    assert.equal(notificationCalls, 1);

    const unsaveResponse = response();
    await unsaveProperty(
      {
        params: { propertyId: String(propertyId) },
        user: { userId: String(userId) },
      },
      unsaveResponse,
    );
    await unsaveProperty(
      {
        params: { propertyId: String(propertyId) },
        user: { userId: String(userId) },
      },
      response(),
    );

    assert.equal(unsaveResponse.statusCode, 200);
    assert.equal(unsaveResponse.body.saved, false);
    assert.equal(saved.length, 0);
    assert.equal(saveCalls, 2);
    assert.equal(notificationCalls, 1);
  } finally {
    Properties.findById = originals.findProperty;
    Users.findById = originals.findUser;
    NotificationOutboxEvent.create = originals.createNotification;
  }
});

test("saved-property retrieval ignores and removes stale property references", async () => {
  const originals = {
    findProperties: Properties.find,
    findUser: Users.findById,
    updateUser: Users.updateOne,
  };
  const userId = new mongoose.Types.ObjectId();
  const savedPropertyId = new mongoose.Types.ObjectId();
  const deletedPropertyId = new mongoose.Types.ObjectId();
  const property = { _id: savedPropertyId, name: "Saved property" };
  let cleanup;
  Users.findById = () => ({
    select: async () => ({
      _id: userId,
      saved: [savedPropertyId, deletedPropertyId],
    }),
  });
  Properties.find = async () => [property];
  Users.updateOne = async (...args) => {
    cleanup = args;
  };

  try {
    const res = response();
    await getSavedProperties({ user: { userId: String(userId) } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.savedPropertyIds, [String(savedPropertyId)]);
    assert.deepEqual(res.body.properties, [property]);
    assert.deepEqual(cleanup, [
      { _id: userId },
      { $pull: { saved: { $in: [deletedPropertyId] } } },
    ]);
  } finally {
    Properties.find = originals.findProperties;
    Users.findById = originals.findUser;
    Users.updateOne = originals.updateUser;
  }
});
