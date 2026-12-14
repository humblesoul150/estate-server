const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const {
  getPublicProfile,
  getPublicProfilesBatch,
} = require("../controllers/userController");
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

test("public lister profile includes public ratings for an admin-owned listing", async () => {
  const originalFindById = Users.findById;
  const userId = new mongoose.Types.ObjectId();
  let selectedFields;
  Users.findById = (id) => {
    assert.equal(id, userId.toString());
    return {
      select: async (fields) => {
        selectedFields = fields;
        return {
          _id: userId,
          firstName: "Property",
          lastName: "Lister",
          role: "admin",
          avatar: {},
          bio: "",
          publicContact: {},
          averageRating: 4.5,
          totalReviews: 2,
          ratingCount: 2,
        };
      },
    };
  };

  try {
    const res = response();
    await getPublicProfile({ params: { userId: userId.toString() } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.user.id, userId.toString());
    assert.equal(res.body.user.role, "admin");
    assert.equal(res.body.user.averageRating, 4.5);
    assert.equal(res.body.user.totalReviews, 2);
    assert.match(selectedFields, /averageRating/);
    assert.match(selectedFields, /totalReviews/);
  } finally {
    Users.findById = originalFindById;
  }
});

test("batch public profiles deduplicate IDs and respect public contact settings", async () => {
  const originalFind = Users.find;
  const firstUserId = new mongoose.Types.ObjectId();
  const secondUserId = new mongoose.Types.ObjectId();
  let filter;
  let selectedFields;
  Users.find = (query) => {
    filter = query;
    return {
      select: async (fields) => {
        selectedFields = fields;
        return [
          {
            _id: firstUserId,
            firstName: "Public",
            lastName: "Lister",
            role: "landlord",
            phoneNumber: "555-0100",
            email: "private@example.test",
            publicContact: { showPhone: true, showEmail: false },
            averageRating: 4.5,
            totalReviews: 3,
          },
          {
            _id: secondUserId,
            firstName: "Internal",
            role: "tenant",
            password: "must-not-appear",
          },
        ];
      },
    };
  };

  try {
    const res = response();
    await getPublicProfilesBatch(
      {
        body: {
          userIds: [
            firstUserId.toString(),
            firstUserId.toString(),
            secondUserId.toString(),
          ],
        },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(filter, {
      _id: { $in: [firstUserId.toString(), secondUserId.toString()] },
    });
    assert.match(selectedFields, /publicContact/);
    assert.equal(res.body.users.length, 1);
    assert.equal(res.body.users[0].id, firstUserId.toString());
    assert.equal(res.body.users[0].phoneNumber, "555-0100");
    assert.equal("email" in res.body.users[0], false);
    assert.equal("password" in res.body.users[0], false);
  } finally {
    Users.find = originalFind;
  }
});

test("batch public profiles rejects malformed or oversized ID lists", async () => {
  const originalFind = Users.find;
  let findCalled = false;
  Users.find = () => {
    findCalled = true;
    throw new Error("Should not query users for invalid IDs");
  };

  try {
    for (const userIds of [[], ["invalid-id"], Array(101).fill(
      new mongoose.Types.ObjectId().toString(),
    )]) {
      const res = response();
      await getPublicProfilesBatch({ body: { userIds } }, res);

      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.body, {
        message: "Provide between 1 and 100 valid lister IDs.",
      });
    }
    assert.equal(findCalled, false);
  } finally {
    Users.find = originalFind;
  }
});
