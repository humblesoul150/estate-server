const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);

const templateContent = (notification) => ({
  property_submitted: {
    subject: "A property listing needs review",
    heading: "New property submitted",
    intro: notification.body,
  },
  property_approved: {
    subject: "Your property has been approved",
    heading: "Property approved",
    intro: notification.body,
  },
  property_rejected: {
    subject: "An update about your property",
    heading: "Property moderation update",
    intro: notification.body,
  },
  message_received: {
    subject: "You have a new message",
    heading: "New message",
    intro: notification.body,
  },
  support_message_received: {
    subject: "You have a customer-care update",
    heading: "Customer-care update",
    intro: notification.body,
  },
  deal_for_saved_property: {
    subject: "A deal is available for a saved property",
    heading: "A saved property has a deal",
    intro: notification.body,
  },
  contacted_listing_updated: {
    subject: "A listing you contacted has changed",
    heading: "Listing update",
    intro: notification.body,
  },
  property_review_received: {
    subject: "Your property received a review",
    heading: "New property review",
    intro: notification.body,
  },
  property_saved: {
    subject: "Someone saved your property",
    heading: "Your property was saved",
    intro: notification.body,
  },
  saved_property_updated: {
    subject: "A property you saved has been updated",
    heading: "Saved property update",
    intro: notification.body,
  },
  announcement: {
    subject: "An update from Estate",
    heading: "Announcement",
    intro: notification.body,
  },
});

const buildNotificationEmail = (notification, appName = "Estate App") => {
  const content = templateContent(notification)[notification.type];
  if (!content) return null;
  const heading = escapeHtml(content.heading);
  const body = escapeHtml(content.intro);
  const brand = escapeHtml(appName);
  return {
    subject: content.subject,
    text: `${content.heading}\n\n${content.intro}\n\n${brand}`,
    html: `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#101828;line-height:1.6"><main style="max-width:620px;margin:24px auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px"><p style="color:#475467">${brand}</p><h1 style="font-size:22px">${heading}</h1><p>${body}</p></main></body></html>`,
  };
};

module.exports = { buildNotificationEmail, escapeHtml };
