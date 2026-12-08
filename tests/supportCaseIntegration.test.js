const assert = require("node:assert/strict");
const { test } = require("node:test");
const axios = require("axios");
const mongoose = require("mongoose");
const SupportCase = require("../models/supportCase");
const Users = require("../models/user");
const {
  createSupportCase,
  _test: { buildExternalSupportPayload, getSubmissionHash },
} = require("../controllers/supportCaseController");
const {
  getExternalSupportConfig,
  postExternalSupportCase,
  validateExternalSupportResponse,
} = require("../utils/externalSupportIntegration");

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

const validCase = () => ({
  caseId: "case_65aabbccddeeff0011223344",
  subject: "Unable to access my account",
  priority: "medium",
  user: {
    id: "65aabbccddeeff0011223344",
    firstName: "Joel",
    lastName: "Jonathan",
    email: "joel@example.com",
    phoneNumber: "741745165",
    gender: "male",
    avatar: "https://cdn.example/avatar.jpg",
  },
  assignee: null,
  messages: [
    {
      id: "message_65aabbccddeeff0011223345",
      sender: "user",
      body: "I still cannot sign in.",
      createdAt: new Date("2026-11-28T06:42:32.848Z"),
    },
  ],
  attachments: ["https://cdn.example/support.png"],
  createdAt: new Date("2026-11-28T06:42:32.848Z"),
  updatedAt: new Date("2026-11-29T06:42:32.848Z"),
});

test("outbound support payload matches the agreed case contract exactly", () => {
  const payload = buildExternalSupportPayload(validCase());

  assert.deepEqual(Object.keys(payload), [
    "id",
    "subject",
    "priority",
    "user",
    "assignee",
    "messages",
    "attachments",
    "createdAt",
    "updatedAt",
  ]);
  assert.deepEqual(Object.keys(payload.user), [
    "id",
    "firstName",
    "lastName",
    "email",
    "phoneNumber",
    "gender",
    "avatar",
  ]);
  assert.equal(payload.priority, "medium");
  assert.equal(payload.messages[0].sender, "user");
  assert.equal(payload.messages[0].createdAt, "2026-11-28T06:42:32.848Z");
  assert.equal(payload.createdAt, "2026-11-28T06:42:32.848Z");
  assert.equal(payload.updatedAt, payload.createdAt);
  assert.equal("category" in payload, false);
  assert.equal("status" in payload, false);
});

test("external support integration requires a separate strong key and HTTPS in production", () => {
  const names = [
    "EXTERNAL_SUPPORT_ENDPOINT_URL",
    "EXTERNAL_SUPPORT_API_KEY",
    "INTEGRATION_API_KEY",
    "INTEGRATION_BAN_API_KEY",
    "NODE_ENV",
    "ESTATE_ALLOW_LEGACY_INTEGRATIONS",
  ];
  const previous = Object.fromEntries(
    names.map((name) => [name, process.env[name]]),
  );
  try {
    process.env.EXTERNAL_SUPPORT_ENDPOINT_URL = "http://pot.example/support";
    process.env.EXTERNAL_SUPPORT_API_KEY =
      "dedicated-external-support-key-with-32-bytes";
    process.env.INTEGRATION_API_KEY = "different-read-key";
    process.env.INTEGRATION_BAN_API_KEY = "different-ban-key";
    process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = "true";
    process.env.NODE_ENV = "production";

    assert.throws(() => getExternalSupportConfig(), /URL is invalid/);

    process.env.EXTERNAL_SUPPORT_ENDPOINT_URL = "https://pot.example/support";
    assert.deepEqual(getExternalSupportConfig(), {
      endpoint: "https://pot.example/support",
      apiKey: process.env.EXTERNAL_SUPPORT_API_KEY,
    });

    process.env.EXTERNAL_SUPPORT_API_KEY = process.env.INTEGRATION_API_KEY;
    assert.throws(
      () => getExternalSupportConfig(),
      /not configured/,
    );
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test("outbound support request uses the dedicated header and validates HTTP 201 response", async (t) => {
  const originalPost = axios.post;
  let actualRequest;
  axios.post = async (endpoint, payload, config) => {
    actualRequest = { endpoint, payload, config };
    return {
      status: 201,
      data: {
        success: true,
        message: "Case created",
        case: { id: "pot-case-17" },
      },
    };
  };
  t.after(() => {
    axios.post = originalPost;
  });

  const payload = buildExternalSupportPayload(validCase());
  const result = await postExternalSupportCase(payload, payload.id, {
    endpoint: "https://pot.example/support",
    apiKey: "server-only-secret",
  });

  assert.deepEqual(result, {
    message: "Case created",
    externalCaseId: "pot-case-17",
  });
  assert.equal(actualRequest.endpoint, "https://pot.example/support");
  assert.equal(actualRequest.config.headers["X-API-Key"], "server-only-secret");
  assert.equal(actualRequest.config.headers["Idempotency-Key"], payload.id);
  assert.equal(actualRequest.config.timeout, 10_000);
  assert.equal(actualRequest.config.maxRedirects, 0);
  assert.deepEqual(actualRequest.payload, payload);
});

test("external support response rejects status or shape mismatches", () => {
  assert.throws(
    () =>
      validateExternalSupportResponse({
        status: 200,
        data: {
          success: true,
          message: "Case created",
          case: { id: "pot-case-17" },
        },
      }),
    /unexpected response/i,
  );
  assert.throws(
    () =>
      validateExternalSupportResponse({
        status: 201,
        data: { success: true, message: "Case created", case: {} },
      }),
    /unexpected response/i,
  );
});

test("case submission persists a queued case without claiming Pot acceptance", async (t) => {
  const originals = {
    findUser: Users.findById,
    findCase: SupportCase.findOne,
    createCase: SupportCase.create,
    axiosPost: axios.post,
    legacyIntegrations: process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS,
  };
  const userId = new mongoose.Types.ObjectId();
  let createInput;
  let outboundCalls = 0;
  Users.findById = () => ({
    select: async () => ({
      _id: userId,
      firstName: "Joel",
      lastName: "Jonathan",
      email: "joel@example.com",
      phoneNumber: "741745165",
      gender: "male",
      avatar: {},
    }),
  });
  SupportCase.findOne = async () => null;
  process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = "true";
  SupportCase.create = async (input) => {
    createInput = input;
    return {
      ...input,
      _id: new mongoose.Types.ObjectId(),
      externalCaseId: null,
      externalResponseMessage: null,
    };
  };
  axios.post = async () => {
    outboundCalls += 1;
    throw new Error("The controller must not deliver synchronously.");
  };

  t.after(() => {
    Users.findById = originals.findUser;
    SupportCase.findOne = originals.findCase;
    SupportCase.create = originals.createCase;
    axios.post = originals.axiosPost;
    if (originals.legacyIntegrations === undefined) {
      delete process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS;
    } else {
      process.env.ESTATE_ALLOW_LEGACY_INTEGRATIONS = originals.legacyIntegrations;
    }
  });

  const res = response();
  await createSupportCase(
    {
      body: {
        subject: "Unable to access my account",
        description: "I still cannot sign in.",
      },
      files: [],
      user: { userId: String(userId) },
      get: (name) =>
        name.toLowerCase() === "idempotency-key" ? "request-key-0001" : null,
    },
    res,
  );

  assert.equal(res.statusCode, 202);
  assert.equal(res.body.deliveryStatus, "pending");
  assert.equal(createInput.priority, "medium");
  assert.equal(createInput.user.id, String(userId));
  assert.equal(createInput.deliveryAttempts, 0);
  assert.equal(createInput.deliveryPayload.id, createInput.caseId);
  assert.equal(
    createInput.deliveryPayload.updatedAt,
    createInput.deliveryPayload.createdAt,
  );
  assert.equal(outboundCalls, 0);
});

test("resubmitting the same queued case is idempotent and does not create another case", async (t) => {
  const originals = {
    findUser: Users.findById,
    findCase: SupportCase.findOne,
    createCase: SupportCase.create,
  };
  const userId = new mongoose.Types.ObjectId();
  const supportCase = {
    _id: new mongoose.Types.ObjectId(),
    caseId: "case_unconfirmed",
    idempotencyKeyHash: require("crypto")
      .createHash("sha256")
      .update("request-key-0003")
      .digest("hex"),
    submissionHash: getSubmissionHash(
      "Unable to access my account",
      "I still cannot sign in.",
      [],
    ),
    userId,
    subject: "Unable to access my account",
    priority: "medium",
    user: {
      id: String(userId),
      firstName: "Joel",
      lastName: "Jonathan",
      email: "joel@example.com",
      phoneNumber: "741745165",
      gender: "male",
      avatar: null,
    },
    messages: [
      {
        id: "message_unconfirmed",
        sender: "user",
        body: "I still cannot sign in.",
        createdAt: new Date("2026-11-28T06:42:32.848Z"),
      },
    ],
    attachments: [],
    createdAt: new Date("2026-11-28T06:42:32.848Z"),
    updatedAt: new Date("2026-11-28T06:42:32.848Z"),
    deliveryStatus: "pending",
  };
  let createCalls = 0;
  Users.findById = () => {
    throw new Error("Existing idempotent submissions must not refetch the user.");
  };
  SupportCase.findOne = async () => supportCase;
  SupportCase.create = async () => {
    createCalls += 1;
    throw new Error("Existing idempotent submissions must not create a case.");
  };

  t.after(() => {
    Users.findById = originals.findUser;
    SupportCase.findOne = originals.findCase;
    SupportCase.create = originals.createCase;
  });

  const res = response();
  await createSupportCase(
    {
      body: {
        subject: "Unable to access my account",
        description: "I still cannot sign in.",
      },
      files: [],
      user: { userId: String(userId) },
      get: () => "request-key-0003",
    },
    res,
  );

  assert.equal(res.statusCode, 202);
  assert.equal(res.body.caseId, supportCase.caseId);
  assert.equal(res.body.deliveryStatus, "pending");
  assert.equal(createCalls, 0);
});

test("accepted idempotent retry returns stored result without another external request", async (t) => {
  const originalConfig = process.env.EXTERNAL_SUPPORT_ENDPOINT_URL;
  const originalApiKey = process.env.EXTERNAL_SUPPORT_API_KEY;
  const originalReadKey = process.env.INTEGRATION_API_KEY;
  const originalBanKey = process.env.INTEGRATION_BAN_API_KEY;
  const originalFindOne = SupportCase.findOne;
  const originalPost = axios.post;
  process.env.EXTERNAL_SUPPORT_ENDPOINT_URL = "https://pot.example/support";
  process.env.EXTERNAL_SUPPORT_API_KEY =
    "accepted-retry-support-key-with-at-least-32-bytes";
  process.env.INTEGRATION_API_KEY = "different-integration-key";
  process.env.INTEGRATION_BAN_API_KEY = "different-ban-integration-key";

  const existingCase = {
    submissionHash: getSubmissionHash("A request", "A description", []),
    deliveryStatus: "accepted",
    externalResponseMessage: "Already created",
    caseId: "case_existing",
    externalCaseId: "pot_existing",
    priority: "medium",
  };
  SupportCase.findOne = async () => existingCase;
  let outboundCalls = 0;
  axios.post = async () => {
    outboundCalls += 1;
    throw new Error("Must not call");
  };
  t.after(() => {
    SupportCase.findOne = originalFindOne;
    axios.post = originalPost;
    if (originalConfig === undefined) delete process.env.EXTERNAL_SUPPORT_ENDPOINT_URL;
    else process.env.EXTERNAL_SUPPORT_ENDPOINT_URL = originalConfig;
    if (originalApiKey === undefined) delete process.env.EXTERNAL_SUPPORT_API_KEY;
    else process.env.EXTERNAL_SUPPORT_API_KEY = originalApiKey;
    if (originalReadKey === undefined) delete process.env.INTEGRATION_API_KEY;
    else process.env.INTEGRATION_API_KEY = originalReadKey;
    if (originalBanKey === undefined) delete process.env.INTEGRATION_BAN_API_KEY;
    else process.env.INTEGRATION_BAN_API_KEY = originalBanKey;
  });

  const res = response();
  await createSupportCase(
    {
      body: { subject: "A request", description: "A description" },
      files: [],
      user: { userId: new mongoose.Types.ObjectId().toString() },
      get: () => "request-key-0002",
    },
    res,
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.externalCaseId, "pot_existing");
  assert.equal(outboundCalls, 0);
});
