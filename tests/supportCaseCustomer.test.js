const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const SupportCase = require("../models/supportCase");
const {
  getCustomerSupportCase,
  listCustomerSupportCases,
  retryCustomerSupportCaseDelivery,
} = require("../controllers/supportCaseController");

const response = () => ({
  statusCode: null,
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("customer case list is filtered by the authenticated user", async (t) => {
  const originalFind = SupportCase.find;
  const userId = new mongoose.Types.ObjectId();
  let actualFilter;
  SupportCase.find = (filter) => {
    actualFilter = filter;
    return {
      sort() {
        return this;
      },
      limit() {
        return this;
      },
      lean: async () => [],
    };
  };
  t.after(() => {
    SupportCase.find = originalFind;
  });

  const res = response();
  await listCustomerSupportCases({ user: { userId: String(userId) } }, res);

  assert.deepEqual(actualFilter, { userId: String(userId) });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { cases: [] });
});

test("customer case detail returns not found for a case owned by another user", async (t) => {
  const originalFindOne = SupportCase.findOne;
  const userId = new mongoose.Types.ObjectId();
  let actualFilter;
  SupportCase.findOne = (filter) => {
    actualFilter = filter;
    return { lean: async () => null };
  };
  t.after(() => {
    SupportCase.findOne = originalFindOne;
  });

  const res = response();
  await getCustomerSupportCase(
    {
      params: { caseId: "case_private" },
      user: { userId: String(userId) },
    },
    res,
  );

  assert.deepEqual(actualFilter, {
    caseId: "case_private",
    userId: String(userId),
  });
  assert.equal(res.statusCode, 404);
});

test("customer retry can only requeue their own failed case", async (t) => {
  const originals = {
    findOne: SupportCase.findOne,
    findOneAndUpdate: SupportCase.findOneAndUpdate,
  };
  const userId = new mongoose.Types.ObjectId();
  let lookupFilter;
  let retryFilter;
  SupportCase.findOne = async (filter) => {
    lookupFilter = filter;
    return {
      _id: new mongoose.Types.ObjectId(),
      caseId: "case_owned",
      userId,
      deliveryStatus: "failed",
    };
  };
  SupportCase.findOneAndUpdate = async (filter, update) => {
    retryFilter = filter;
    assert.equal(update.$set.deliveryStatus, "pending");
    return {
      caseId: "case_owned",
      deliveryStatus: "pending",
      externalCaseId: null,
      externalResponseMessage: null,
      priority: "medium",
    };
  };
  t.after(() => {
    SupportCase.findOne = originals.findOne;
    SupportCase.findOneAndUpdate = originals.findOneAndUpdate;
  });

  const res = response();
  await retryCustomerSupportCaseDelivery(
    {
      params: { caseId: "case_owned" },
      user: { userId: String(userId) },
    },
    res,
  );

  assert.deepEqual(lookupFilter, {
    caseId: "case_owned",
    userId: String(userId),
  });
  assert.equal(retryFilter.userId, String(userId));
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.deliveryStatus, "pending");
});
