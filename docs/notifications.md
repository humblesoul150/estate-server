# Notifications

Notifications are persisted server-side and scoped to the authenticated recipient. Admins, owners, and customers use the same inbox API; an administrator only receives records addressed to that administrator. The server is authoritative, while Socket.IO events are hints to refresh the inbox.

## REST contract

Routes below require `Authorization: Bearer <JWT>` except the explicitly described logout cleanup endpoint.

### Inbox

- `GET /api/notifications?limit=50&before=<notification-id>&unreadOnly=true|false`

  Returns:

  ```json
  {
    "notifications": [{
      "id": "notification-id",
      "_id": "notification-id",
      "type": "property_approved",
      "category": "ownerPropertyStatusUpdates",
      "title": "Property approved",
      "body": "Your property has been approved and can be listed.",
      "data": { "propertyId": "property-id", "status": "approved", "screen": "owner-property-details" },
      "createdAt": "2026-01-01T12:00:00.000Z",
      "readAt": null,
      "delivery": {
        "inApp": { "status": "sent", "attempts": 0, "sentAt": "2026-01-01T12:00:00.000Z", "reason": null },
        "email": { "status": "pending", "attempts": 0, "sentAt": null, "reason": null },
        "push": { "status": "skipped", "attempts": 0, "sentAt": null, "reason": "no_registered_device" }
      }
    }],
    "nextCursor": null,
    "unreadCount": 1
  }
  ```

  `limit` is 1–100 (default 50). `unreadOnly` defaults to false. Use the returned `nextCursor` notification id as the next request's `before` value. The cursor orders records by creation time and id.

- `GET /api/notifications/unread-count` → `{ "unreadCount": 1 }`
- `PATCH /api/notifications/:notificationId/read` → `{ "notification": <notification> }`
- `PATCH /api/notifications/read-all` → `{ "updatedCount": 3 }`
- `DELETE /api/notifications` → `{ "deletedCount": 3 }`
- `DELETE /api/notifications/:notificationId` → `{ "deleted": true }`

Read operations are recipient-scoped and safe to repeat. The same routes serve a per-admin inbox; they never expose another admin's notifications.

### Device tokens

- `POST /api/notifications/device-token` with
  `{ "token": "ExpoPushToken[...]", "platform": "ios|android|web", "deviceId": "optional" }`
  → `{ "deviceToken": { "id": "token-record-id", "platform": "ios", "createdAt": "..." }, "cleanupCredential": "..." }`
- `DELETE /api/notifications/device-token` with `{ "token": "ExpoPushToken[...]" }` → `{ "removed": true }`
- `DELETE /api/notifications/device-token/cleanup` without a JWT, with
  `{ "token": "ExpoPushToken[...]", "cleanupCredential": "..." }` → `{ "removed": true }`

The cleanup credential is a random bearer secret returned only at registration and rotated on every re-registration, including ownership transfer. Only its hash is stored. The unauthenticated cleanup endpoint is rate-limited and returns the same result for unknown tokens and invalid credentials. Authenticated deletion remains available and is scoped to the current account. Token strings are not returned by the API or stored in inbox notification records.

### Notification preferences

Existing routes remain `GET/PATCH /api/users/me/notification-preferences`. The response contains the authenticated role's applicable preferences. An admin receives `adminPropertySubmissions`; a landlord/property manager receives `ownerPropertyStatusUpdates`. Both default to `true`. For example:

```json
{
  "preferences": {
    "notificationsEnabled": true,
    "emailNotifications": true,
    "adminPropertySubmissions": true
  }
}
```

Partial updates use the existing request envelope, e.g.
`PATCH /api/users/me/notification-preferences` with
`{ "preferences": { "ownerPropertyStatusUpdates": false } }`.
Role-specific fields are rejected for other roles. `promotionalEmails` remains a separate opt-in and is never used to authorize service-notification email.

## Event contract

Notification `type` values are stable `snake_case` names. `data` contains navigation identifiers and relevant event metadata; the inbox body/title do not contain private message contents.

| Type | Recipient | Preference gate | `data` fields |
| --- | --- | --- | --- |
| `property_submitted` | each admin | `adminPropertySubmissions` | `propertyId`, `screen` |
| `property_approved`, `property_rejected` | property owner | `ownerPropertyStatusUpdates` | `propertyId`, `status`, optional `reason`, `screen` |
| `message_received` | other property-conversation participant | `messageAndViewingUpdates` | `conversationId`, `messageId`, optional `propertyId`, `screen` |
| `support_message_received` | assigned admin/customer, or admins for unassigned customer messages | `customerCareRequests` for admins; `customerCareUpdates` for customers | `conversationId`, `messageId`, `screen` |
| `deal_for_saved_property` | customers who saved the property's listing | `deals` | `dealId`, `propertyId`, `screen` |
| `contacted_listing_updated` | customers who contacted the property and did not also save it | `contactedOwnerListings` | `dealId`/`propertyId` or `propertyId`, `screen` |
| `property_review_received` | property owner | `ownerPropertyReviews` | `propertyId`, `reviewId`, `screen` |
| `property_saved` | property owner | `ownerPropertySaves` | `propertyId`, `screen` |
| `saved_property_updated` | customers who saved an updated property | `savedPropertyUpdates` | `propertyId`, `screen` |

`notificationsEnabled` is the master gate. Email additionally requires `emailNotifications`; push requires an active registered token. Events are deduplicated by recipient and server-generated event key. Saved-search matches, reminders, location recommendations, and property-view tracking are deliberately not generated.

Notification-generating mutations atomically write a persistent outbox event with the related MongoDB changes. This requires MongoDB replica-set transaction support. The worker retries failed event processing with capped backoff; event processing and recipient notification creation are idempotent.

## Socket.IO hints

On inbox insertion, the recipient's `user:<id>` room receives:

```json
{ "notificationId": "notification-id" }
```

The event name is `notification:new`. Clients should refetch the REST inbox/unread count on this hint and on app resume; socket delivery is not durable.

## Delivery configuration and retries

- Email uses the existing Resend dependency. Configure `RESEND_API_KEY` and `NOTIFICATION_FROM_EMAIL` (a sender email address); `SUPPORT_EMAIL` is the fallback sender. `APP_NAME` customizes the branded, typed HTML/text notification templates. Password-reset mail continues to use its existing transport and template.
- Push uses Expo Push API for registered Expo tokens. Set `NOTIFICATION_PUSH_PROVIDER=expo` to enable it. `EXPO_ACCESS_TOKEN` is optional and is sent as a bearer token when present.
- The database-backed worker retries pending/failed channel deliveries. Optional controls: `NOTIFICATION_WORKER_INTERVAL_MS` (default 30000), `NOTIFICATION_MAX_DELIVERY_ATTEMPTS` (default 8), `NOTIFICATION_RETRY_BASE_MS` (default 30000), and `NOTIFICATION_RETRY_MAX_MS` (default 3600000).
- The persistent event outbox worker uses `NOTIFICATION_OUTBOX_WORKER_INTERVAL_MS` (default 30000), `NOTIFICATION_OUTBOX_RETRY_BASE_MS` (default 30000), and `NOTIFICATION_OUTBOX_RETRY_MAX_MS` (default 3600000).
- A missing provider leaves eligible delivery pending until configured. Each channel records status, attempt count, sent time, and an internal failure reason; inbox responses omit provider errors and device tokens. Disabled preferences and absent email/device destinations are recorded as skipped.
