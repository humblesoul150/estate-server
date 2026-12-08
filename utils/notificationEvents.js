const mongoose = require("mongoose");
const Conversation = require("../models/converation");
const Property = require("../models/property");
const User = require("../models/user");
const logger = require("../configs/logger");
const { createNotifications } = require("./notificationService");

const asId = (value) => String(value?._id ?? value ?? "");
const propertyTitle = (property) => property?.name?.trim() || "Your property";
const isDatabaseReady = () => mongoose.connection.readyState === 1;

const dispatchSafely = async (recipientIds, event, app, options = {}) => {
  if (!isDatabaseReady()) {
    if (options.strict) throw new Error("Database is unavailable for notification dispatch.");
    return [];
  }
  try {
    return await createNotifications(recipientIds, {
      ...event,
      app,
      strict: options.strict,
    });
  } catch (error) {
    if (options.strict) throw error;
    logger.error("Unable to create notification event", {
      type: event.type,
      eventKey: event.eventKey,
      message: error.message,
    });
    return [];
  }
};

const notifyPropertySubmitted = async (property, app, options = {}) => {
  if (!isDatabaseReady()) {
    if (options.strict) throw new Error("Database is unavailable for notification dispatch.");
    return [];
  }
  const admins = await User.find({ role: "admin" }).select("_id").lean();
  return dispatchSafely(
    admins.map(({ _id }) => _id),
    {
      eventKey: `property-submitted:${asId(property)}`,
      type: "property_submitted",
      title: "Property submitted for review",
      body: `${propertyTitle(property)} is waiting for moderation.`,
      data: { propertyId: asId(property), screen: "admin-property-review" },
    },
    app,
    options,
  );
};

const notifyPropertyModerated = (property, status, app, options = {}) => {
  if (!["approved", "rejected"].includes(status)) return Promise.resolve([]);
  const approved = status === "approved";
  return dispatchSafely(
    [property.ownerId],
    {
      eventKey: `property-${status}:${asId(property)}:${property.updatedAt?.getTime?.() || Date.now()}`,
      type: approved ? "property_approved" : "property_rejected",
      title: approved ? "Property approved" : "Property needs an update",
      body: approved
        ? `${propertyTitle(property)} has been approved and can be listed.`
        : `${propertyTitle(property)} was not approved. Review the moderation notes in your listings.`,
      data: {
        propertyId: asId(property),
        status,
        ...(status === "rejected" && property.moderationReason
          ? { reason: property.moderationReason }
          : {}),
        screen: "owner-property-details",
      },
    },
    app,
    options,
  );
};

const notifyMessageReceived = (conversation, message, senderId, receiverId, app, options = {}) => {
  if (conversation.type === "admin_direct") {
    if (!receiverId) return Promise.resolve([]);
    return dispatchSafely(
      [receiverId],
      {
        eventKey: `message:${asId(message)}`,
        type: "message_received",
        title: "Message from Estate Team",
        body: "Estate Team sent you a message.",
        channels: ["in_app", "push"],
        data: {
          conversationId: asId(conversation),
          messageId: asId(message),
          screen: "conversation",
        },
      },
      app,
      options,
    );
  }

  if (conversation.type === "support") {
    if (receiverId) {
      return dispatchSafely(
        [receiverId],
        {
          eventKey: `support-message:${asId(message)}`,
          type: "support_message_received",
          title: "New customer-care message",
          body: "You have a new message in a customer-care conversation.",
          data: {
            conversationId: asId(conversation),
            messageId: asId(message),
            screen: "support-conversation",
          },
        },
        app,
        options,
      );
    }

    if (!isDatabaseReady()) {
      if (options.strict) {
        return Promise.reject(new Error("Database is unavailable for notification dispatch."));
      }
      return Promise.resolve([]);
    }
    return User.find({ role: "admin" })
      .select("_id")
      .lean()
      .then((admins) =>
        dispatchSafely(
          admins.map(({ _id }) => _id),
          {
            eventKey: `support-message:${asId(message)}`,
            type: "support_message_received",
            title: "New customer-care request",
            body: "A customer has sent a message to customer care.",
            data: {
              conversationId: asId(conversation),
              messageId: asId(message),
              screen: "admin-support",
            },
          },
          app,
          options,
        ),
      );
  }

  const recipient = receiverId || conversation.participants?.find(
    (participant) => asId(participant) !== senderId,
  );
  if (!recipient) return Promise.resolve([]);
  return dispatchSafely(
    [recipient],
    {
      eventKey: `message:${asId(message)}`,
      type: "message_received",
      title: "New property message",
      body: "You have a new message about a property.",
      data: {
        conversationId: asId(conversation),
        messageId: asId(message),
        ...(conversation.property ? { propertyId: asId(conversation.property) } : {}),
        screen: "conversation",
      },
    },
    app,
    options,
  );
};

const notifySupportCaseCreated = (payload, app, options = {}) =>
  dispatchSafely(
    [payload.userId],
    {
      eventKey: `support-case-created:${payload.caseId}`,
      type: "support_message_received",
      title: "Support request received",
      body: "Customer Care has received your support request.",
      data: {
        caseId: payload.caseId,
        externalCaseId: payload.externalCaseId,
        screen: "customer-care",
      },
    },
    app,
    options,
  );

const notifySupportCaseReply = (payload, app, options = {}) =>
  dispatchSafely(
    [payload.userId],
    {
      eventKey: `support-case-reply:${payload.actionId}`,
      type: "support_message_received",
      title: "Customer Care replied",
      body: "Customer Care has replied to your support case.",
      data: {
        caseId: payload.caseId,
        messageId: payload.messageId,
        screen: "customer-care",
      },
    },
    app,
    options,
  );

const notifyPropertyReview = (property, review, app, options = {}) =>
  dispatchSafely(
    [property.ownerId],
    {
      eventKey: `property-review:${asId(review)}`,
      type: "property_review_received",
      title: "New property review",
      body: `${propertyTitle(property)} received a new ${Number(review.rating)}-star review.`,
      data: {
        propertyId: asId(property),
        reviewId: asId(review),
        screen: "owner-property-reviews",
      },
    },
    app,
    options,
  );

const notifyPropertySaved = (property, saverId, savedAt, app, options = {}) =>
  dispatchSafely(
    [property.ownerId],
    {
      eventKey: `property-saved:${asId(property)}:${asId(saverId)}:${savedAt}`,
      type: "property_saved",
      title: "Your property was saved",
      body: "A customer added your property to their saved properties.",
      data: { propertyId: asId(property), screen: "owner-property-details" },
    },
    app,
    options,
  );

const notifyPropertyChanged = async (property, app, options = {}) => {
  if (!isDatabaseReady()) {
    if (options.strict) throw new Error("Database is unavailable for notification dispatch.");
    return [];
  }
  const propertyId = property._id;
  const [savers, conversations] = await Promise.all([
    User.find({ saved: propertyId }).select("_id").lean(),
    Conversation.find({ type: "property", property: propertyId })
      .select("participants")
      .lean(),
  ]);
  const ownerId = asId(property.ownerId);
  const savedIds = new Set(
    savers.map(({ _id }) => asId(_id)).filter((id) => id !== ownerId),
  );
  const contactedIds = new Set();
  for (const conversation of conversations) {
    for (const participant of conversation.participants || []) {
      const id = asId(participant);
      if (id && id !== ownerId && !savedIds.has(id)) contactedIds.add(id);
    }
  }

  const timestamp = options.occurredAt?.getTime?.() ||
    property.updatedAt?.getTime?.() || Date.now();
  const eventBase = `property-updated:${asId(property)}:${timestamp}`;
  const eventData = {
    propertyId: asId(property),
    screen: "property-details",
  };
  await Promise.all([
    dispatchSafely([...savedIds], {
      eventKey: `${eventBase}:saved`,
      type: "saved_property_updated",
      title: "Saved property updated",
      body: `${propertyTitle(property)}, a property you saved, has new listing details.`,
      data: eventData,
    }, app, options),
    dispatchSafely([...contactedIds], {
      eventKey: `${eventBase}:contacted`,
      type: "contacted_listing_updated",
      title: "A listing you contacted has changed",
      body: `${propertyTitle(property)} has new listing details.`,
      data: eventData,
    }, app, options),
  ]);
};

const notifyDealPublished = async (deal, app, options = {}) => {
  if (!isDatabaseReady()) {
    if (options.strict) throw new Error("Database is unavailable for notification dispatch.");
    return [];
  }
  const property = options.property ||
    await Property.findById(deal.propertyId).select("name ownerId").lean();
  if (!property) return [];
  const [savers, conversations] = await Promise.all([
    User.find({ saved: deal.propertyId }).select("_id").lean(),
    Conversation.find({ type: "property", property: deal.propertyId })
      .select("participants")
      .lean(),
  ]);
  const ownerId = asId(property.ownerId);
  const savedIds = new Set(
    savers.map(({ _id }) => asId(_id)).filter((id) => id !== ownerId),
  );
  const contactedIds = new Set();
  for (const conversation of conversations) {
    for (const participant of conversation.participants || []) {
      const id = asId(participant);
      if (id && id !== ownerId && !savedIds.has(id)) contactedIds.add(id);
    }
  }

  const dealVersion = options.occurredAt?.getTime?.() ||
    deal.publishedAt?.getTime?.() || Date.now();
  const eventBase = `deal-published:${asId(deal)}:${dealVersion}`;
  const eventData = {
    dealId: asId(deal),
    propertyId: asId(deal.propertyId),
    screen: "deal-details",
  };
  await Promise.all([
    dispatchSafely([...savedIds], {
      eventKey: `${eventBase}:saved`,
      type: "deal_for_saved_property",
      title: "Deal on a saved property",
      body: `A deal is now available for ${propertyTitle(property)}.`,
      data: eventData,
    }, app, options),
    dispatchSafely([...contactedIds], {
      eventKey: `${eventBase}:contacted`,
      type: "contacted_listing_updated",
      title: "A deal is available on a listing you contacted",
      body: `A new deal is available for ${propertyTitle(property)}.`,
      data: eventData,
    }, app, options),
  ]);
};

const processNotificationOutboxEvent = async (outboxEvent, app) => {
  const payload = outboxEvent.payload || {};
  const strictOptions = { strict: true };
  switch (outboxEvent.type) {
    case "property_submitted":
      return notifyPropertySubmitted(payload.property, app, strictOptions);
    case "property_moderated":
      return notifyPropertyModerated(
        payload.property,
        payload.status,
        app,
        strictOptions,
      );
    case "property_updated":
      return notifyPropertyChanged(payload.property, app, {
        ...strictOptions,
        occurredAt: payload.occurredAt ? new Date(payload.occurredAt) : null,
      });
    case "deal_published":
      return notifyDealPublished(payload.deal, app, {
        ...strictOptions,
        property: payload.property,
        occurredAt: payload.occurredAt ? new Date(payload.occurredAt) : null,
      });
    case "message_received":
      return notifyMessageReceived(
        payload.conversation,
        payload.message,
        String(payload.senderId),
        payload.receiverId ? String(payload.receiverId) : null,
        app,
        strictOptions,
      );
    case "support_case_created":
      return notifySupportCaseCreated(payload, app, strictOptions);
    case "support_case_reply":
      return notifySupportCaseReply(payload, app, strictOptions);
    case "communications_announcement_batch":
      return require("./communicationCampaigns")
        .processAnnouncementBatch(payload.campaignId, app)
        .catch(async (error) => {
          const CommunicationCampaign = require("../models/communicationCampaign");
          await CommunicationCampaign.updateOne(
            { _id: payload.campaignId, status: { $ne: "completed" } },
            { $set: { status: "failed", lastError: "Announcement delivery batch failed" } },
          );
          throw error;
        });
    case "property_review_received":
      return notifyPropertyReview(payload.property, payload.review, app, strictOptions);
    case "property_saved":
      return notifyPropertySaved(
        payload.property,
        payload.saverId,
        payload.savedAt,
        app,
        strictOptions,
      );
    default:
      throw new Error(`Unknown notification outbox event type: ${outboxEvent.type}`);
  }
};

module.exports = {
  notifyDealPublished,
  notifyMessageReceived,
  notifyPropertyChanged,
  notifyPropertyModerated,
  notifyPropertyReview,
  notifyPropertySaved,
  notifyPropertySubmitted,
  notifySupportCaseCreated,
  processNotificationOutboxEvent,
};
