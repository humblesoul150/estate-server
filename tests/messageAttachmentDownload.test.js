const assert = require("node:assert/strict");
const { once } = require("node:events");
const { PassThrough, Readable } = require("node:stream");
const { test } = require("node:test");
const axios = require("axios");
const cloudinary = require("../configs/cloudinary");
const logger = require("../configs/logger");
const Conversation = require("../models/converation");
const Message = require("../models/message");
const { downloadMessageAttachment } = require("../controllers/messageControllers");

const response = () => {
  const res = new PassThrough();
  res.statusCode = null;
  res.body = null;
  res.headers = {};
  res.status = function (code) {
    this.statusCode = code;
    return this;
  };
  res.json = function (body) {
    this.body = body;
    this.end();
    return this;
  };
  res.setHeader = function (name, value) {
    this.headers[name.toLowerCase()] = value;
    return this;
  };
  res.attachment = function (fileName) {
    this.fileName = fileName;
    this.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    return this;
  };
  return res;
};

const queryWithSelect = (value) => ({
  select: () => Promise.resolve(value),
});

const restoreMocks = (t) => {
  const original = {
    conversationFindOne: Conversation.findOne,
    messageFindOne: Message.findOne,
    axiosGet: axios.get,
    privateDownloadUrl: cloudinary.utils.private_download_url,
    loggerError: logger.error,
  };
  t.after(() => {
    Conversation.findOne = original.conversationFindOne;
    Message.findOne = original.messageFindOne;
    axios.get = original.axiosGet;
    cloudinary.utils.private_download_url = original.privateDownloadUrl;
    logger.error = original.loggerError;
  });
};

const request = (overrides = {}) => ({
  params: {
    conversationId: "64b000000000000000000001",
    messageId: "64b000000000000000000003",
  },
  user: { userId: "64b000000000000000000002", role: "user" },
  ...overrides,
});

test("invalid attachment references are rejected before database access", async (t) => {
  restoreMocks(t);
  Conversation.findOne = () => {
    assert.fail("Invalid references must not query conversations");
  };

  const res = response();
  await downloadMessageAttachment(
    request({ params: { conversationId: "invalid", messageId: "also-invalid" } }),
    res,
  );

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.message, "Invalid attachment reference.");
});

test("attachment download hides conversations the requester cannot access", async (t) => {
  restoreMocks(t);
  let queriedMessage = false;
  Conversation.findOne = () => queryWithSelect(null);
  Message.findOne = () => {
    queriedMessage = true;
    return queryWithSelect(null);
  };
  axios.get = async () => {
    assert.fail("Unauthorized attachment requests must not reach Cloudinary");
  };

  const res = response();
  await downloadMessageAttachment(request(), res);

  assert.equal(res.statusCode, 404);
  assert.equal(res.body.message, "Attachment not found.");
  assert.equal(queriedMessage, false);
});

test("authorized attachment downloads stream from a signed Cloudinary URL", async (t) => {
  restoreMocks(t);
  let accessQuery;
  let messageQuery;
  let signingRequest;
  let upstreamRequest;
  Conversation.findOne = (query) => {
    accessQuery = query;
    return queryWithSelect({ _id: "64b000000000000000000001" });
  };
  Message.findOne = (query) => {
    messageQuery = query;
    return queryWithSelect({
      messageType: "file",
      attachment: {
        publicId: "estate/messages/lease",
        resourceType: "raw",
        fileName: "lease.pdf",
        mimeType: "application/pdf",
        url: "https://res.cloudinary.com/private/lease.pdf",
      },
    });
  };
  cloudinary.utils.private_download_url = (publicId, format, options) => {
    signingRequest = { publicId, format, options };
    return "https://api.cloudinary.test/signed-download";
  };
  axios.get = async (url, options) => {
    upstreamRequest = { url, options };
    return {
      data: Readable.from([Buffer.from("pdf-content")]),
      headers: {},
    };
  };

  const res = response();
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  await downloadMessageAttachment(request(), res);
  if (!res.writableEnded) await once(res, "finish");

  assert.equal(accessQuery._id, request().params.conversationId);
  assert.deepEqual(accessQuery.$or, [
    { participants: request().user.userId },
    { type: "support", supportAssignee: request().user.userId },
  ]);
  assert.deepEqual(messageQuery, {
    _id: request().params.messageId,
    conversation: request().params.conversationId,
    deleted: { $ne: true },
  });
  assert.equal(signingRequest.publicId, "estate/messages/lease");
  assert.equal(signingRequest.format, "pdf");
  assert.equal(signingRequest.options.resource_type, "raw");
  assert.equal(signingRequest.options.type, "upload");
  assert.ok(signingRequest.options.expires_at > Math.floor(Date.now() / 1000));
  assert.equal(upstreamRequest.url, "https://api.cloudinary.test/signed-download");
  assert.equal(upstreamRequest.options.responseType, "stream");
  assert.equal(res.statusCode, 200);
  assert.equal(res.fileName, "lease.pdf");
  assert.equal(res.headers["content-type"], "application/pdf");
  assert.equal(res.headers["cache-control"], "private, no-store");
  assert.equal(Buffer.concat(chunks).toString(), "pdf-content");
});

test("Cloudinary authorization errors are returned as a safe gateway error", async (t) => {
  restoreMocks(t);
  logger.error = () => {};
  Conversation.findOne = () => queryWithSelect({ _id: "64b000000000000000000001" });
  Message.findOne = () =>
    queryWithSelect({
      messageType: "file",
      attachment: {
        publicId: "estate/messages/lease",
        resourceType: "raw",
        fileName: "lease.pdf",
        mimeType: "application/pdf",
      },
    });
  cloudinary.utils.private_download_url = () =>
    "https://api.cloudinary.test/signed-download";
  axios.get = async () => {
    const error = new Error("Cloudinary authorization failed");
    error.response = { status: 401 };
    throw error;
  };

  const res = response();
  await downloadMessageAttachment(request(), res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.message, "The attachment service is temporarily unavailable.");
});
