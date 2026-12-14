# External User Integration API

## Endpoint

`GET /v1/users`

This is a read-only service-to-service endpoint. It returns users in ascending ID order using cursor pagination.

## Authentication

Send the permanent integration key in the `X-API-Key` header:

```http
X-API-Key: <integration-secret>
```

For multi-app deployments, configure `PORTFOLIO_APP_INTEGRATIONS_JSON` as documented in [external-feedback-integration.md](./external-feedback-integration.md). Estate resolves the app from this app-scoped key and checks the requested scope. The same per-app key can authorize multiple scopes, but must be different from that app's Estate-to-Portfolio delivery key. The legacy scalar keys below are migration-only; they do not provide app-level tenant isolation.

Legacy authentication is disabled unless `ESTATE_ALLOW_LEGACY_INTEGRATIONS=true` is explicitly set. Unset the migration-only switch after all callers use app-scoped credentials.

The endpoint is rate-limited to 30 requests per minute and pages contain at most 100 users. It sends `Cache-Control: no-store`.

## Ban and unban users

Ban and unban operations require the `users:ban` scope on the app-scoped `estateApiKey`. The same key may also authorize read-only scopes for that app; do not reuse it for Estate-to-Portfolio delivery or another app.

Ban a user:

```http
PUT /v1/users/<user-id>/ban
X-API-Key: <ban-integration-secret>
Content-Type: application/json

{"reason":"Reason for the ban"}
```

`reason` is required, trimmed, and limited to 500 characters. Unban a user with:

```http
DELETE /v1/users/<user-id>/unban
X-API-Key: <ban-integration-secret>
Content-Type: application/json

{"reason":"Optional unban explanation"}
```

The unban reason is optional and is also limited to 500 characters. Requests are idempotent: a repeated operation in the current state does not create another state-transition audit record. State changes and their audit records are committed together; if audit persistence fails, the transaction is aborted. Ban transitions are recorded with the target user ID, action, previous/new state, supplied reason, integration actor, and a generated request ID. Ban reasons are not returned in operation responses or login errors.

Successful requests return `200` with the affected `userId`, generated `requestId`, and current `isBanned.status`. Invalid IDs or bodies return `400`; missing users return `404`; missing/incorrect credentials return `401`; an unconfigured ban key or inability to disconnect active sessions returns `503`. A socket-disconnect failure response means the ban was committed but the client should retry to ensure active sockets are closed.

The ban write limiter allows 10 requests per minute. Banning clears online/login presence and disconnects the user's active sockets. Login with valid credentials for a banned user returns HTTP `403` and `code: "ACCOUNT_BANNED"` with: `Your account has been banned. Please contact Customer Care for more information.` Invalid passwords still receive the generic invalid-credentials response. Protected HTTP requests and new Socket.IO connections using existing JWTs are rejected while the account is banned.

The integration API is server-to-server. Browser CORS does not protect the key; do not make ban requests directly from the estate app or any browser client.

## Portfolio Communications

The Portfolio dashboard sends communications through its own backend. Portfolio uses the same app-scoped `estateApiKey` and `X-API-Key` authentication used for the other authorized Estate integration endpoints; never expose this credential to a browser or mobile client.

Add `communications:read` and `communications:write` to that app's `scopes` in Estate's app mapping. The API key's app association, not the request body or CORS Origin, determines which users and campaigns are visible.

The endpoints are mounted under `/api/integrations/communications`:

- `GET /` returns recent campaign history for the bound app.
- `POST /announcements` queues an announcement for selected users and requested channels.
- `POST /direct-messages` creates a one-way message in the recipient's Estate chat.

POST requests require `X-API-Key`, the configured `appId`, and an `Idempotency-Key`. Reusing an idempotency key with identical content returns the original campaign; reusing it with different content returns `409`. Announcement processing is persisted and delivered in bounded batches through Estate's notification outbox. Notification preferences and available device tokens affect delivery. Email is only eligible for verified users who enable both `emailNotifications` and `promotionalEmails`; in-app and push delivery do not require verification. Direct-message conversations are marked read-only and the Estate app hides the reply composer; server routes also reject message, attachment, deletion, and typing writes.

The user export accepts `search` and `verification=verified|unverified` alongside the existing cursor and limit. Its `capabilities.activeSubscriptions` value is currently `false`: Estate Server has no reliable active-subscription source, so subscriber targeting is unavailable and returns `503` rather than guessing from subscription references.

## Customer support case creation

Authenticated customers can read their app's Active subscription tiers from `GET /api/users/me/subscription-plans`. See [subscription-tier-integration.md](./subscription-tier-integration.md) for app resolution, Portfolio credentials, and the response contract.

Apps can read published Portfolio legal documents through Estate's public endpoints at `/api/public/apps/:slug/legal-documents` and `/api/public/apps/:slug/legal-documents/:type`. See [public-legal-document-proxy.md](./public-legal-document-proxy.md) for slug configuration and response behavior.

The estate-app-facing case endpoint is `POST /api/support/cases`. It requires the user's normal Bearer JWT, an `Idempotency-Key` header, and a multipart form with `subject`, `description`, and up to five `attachments` images. Subject is limited to 160 characters, description to 4,000 characters, and each image to 5 MB. User profile fields are read from the authenticated account, never accepted from the request.

The server stores the case locally with priority defaulting to lowercase `medium`, uploads images, and records the case as a durable delivery job. A worker selects the app's `portfolioApiBaseUrl` and `portfolioApiKey` from `PORTFOLIO_APP_INTEGRATIONS_JSON` and sends a server-to-server JSON POST to `/api/integrations/support/cases`. Production requires HTTPS. `INTEGRATION_CORS_ALLOWED_ORIGINS` is only a browser CORS allowlist and does not determine the app.

The outbound case object contains exactly:

```json
{
  "id": "case_...",
  "subject": "...",
  "priority": "medium",
  "user": {
    "id": "...",
    "firstName": "...",
    "lastName": "...",
    "email": "...",
    "phoneNumber": "...",
    "gender": "...",
    "avatar": null
  },
  "assignee": null,
  "messages": [
    {
      "id": "message_...",
      "sender": "user",
      "body": "...",
      "createdAt": "..."
    }
  ],
  "attachments": [],
  "createdAt": "...",
  "updatedAt": "..."
}
```

Timestamps are ISO-8601 UTC strings. Attachment values are externally accessible URLs. No `category` or `status` field is sent; the receiver owns those fields. The receiver must respond with HTTP `201` and JSON containing `{ "success": true, "message": "...", "case": { "id": "..." } }`. Only after validating that response does estate-server mark the case accepted and enqueue the user's confirmation notification. Existing notification preferences control the delivery channels.

Estate-server sends the generated case ID as the outbound `Idempotency-Key`. The portfolio receiver must honor that key and return the same case ID on retries to prevent duplicate tickets after ambiguous timeouts. The receiver returns HTTP `201` for an identical replay because the sender validates `201`.

The app-facing `POST /api/support/cases` returns `202` with `deliveryStatus: "pending"` after the case is durably stored; this means received for delivery, not accepted by the portfolio support team. A worker retries transient failures with bounded exponential backoff and an atomic lease. Terminal delivery failure is visible as `deliveryStatus: "failed"` and can be retried by the case owner. Once the remote response is validated, the case becomes `accepted` and its `externalCaseId` is available. Reusing the same `Idempotency-Key` and identical form data returns the existing case safely; reusing a key with changed content returns `409`.

Authenticated customers can use `GET /api/support/cases` to list their latest 50 cases and `GET /api/support/cases/:caseId` to view one case. Both endpoints scope access to the authenticated user; an unknown or another user's case returns `404`. `POST /api/support/cases/:caseId/retry` retries a failed delivery for that owner. Case messages and status synchronized from the portfolio callback are included in these reads. The app's Customer Care form uses this case workflow; the separate support chat remains available independently.

### Portfolio-to-Estate case updates

The portfolio backend can send dashboard changes to `POST /api/support/integration/cases/:caseId/actions`. The route requires the app-scoped `estateApiKey` with the `support:callback` scope in `PORTFOLIO_APP_INTEGRATIONS_JSON`, plus an `Idempotency-Key` matching `actionId`. The app identity is resolved from the key and the callback is rejected if the case belongs to another app. Production requests must use HTTPS.

Supported payloads are:

```json
{
  "actionId": "action_...",
  "caseId": "case_...",
  "action": "case.updated",
  "changes": {
    "status": "In progress",
    "priority": "high",
    "assignee": {
      "id": "admin-id",
      "name": "Support admin"
    }
  }
}
```

```json
{
  "actionId": "action_...",
  "caseId": "case_...",
  "action": "message.created",
  "message": {
    "id": "action_...",
    "sender": "support",
    "body": "We are reviewing your request.",
    "createdAt": "2026-11-28T07:00:00.000Z"
  }
}
```

Successful requests return `200` with `{ "success": true, "actionId": "...", "applied": true }`. Retrying an action with the same ID is safe; reusing it for different content returns `409`. Support replies are stored on the Estate case and enqueue a user notification.

Generate an inbound key in the Portfolio app's Overview section with `support:write` scope and put it in the Estate app mapping's `portfolioApiKey`. Configure the matching `estateApiKey` as the secret in that Portfolio app's shared API settings, and set its base URL to the Estate API origin. The support callback path is configurable in the same Overview endpoint settings. During migration, deploy the new settings before revoking old keys. Store values in deployment secret managers; never commit them.

## Pagination

Optional query parameters:

- `limit`: integer from 1 to 100; defaults to 50.
- `cursor`: ObjectId from the previous response's `pagination.nextCursor`.

Example:

```http
GET /v1/users?limit=50
```

Response shape:

```json
{
  "users": [],
  "pagination": {
    "limit": 50,
    "hasMore": false,
    "nextCursor": null
  }
}
```

## Exported fields

Each user record includes `id`, `firstName`, `lastName`, `avatar.url`, `role`, `email`, `phoneNumber`, `publicContact`, `gender`, `bio`, `subscription` (subscription IDs only), `coordinates`, `isLoggedIn`, `isOnline`, `lastSeen`, `createdAt`, `isVerified`, and `isBanned` (`status` and `reason`).

Email and phone are included regardless of the public-contact preference flags because this integration was explicitly scoped to receive them. Exact coordinates and ban reasons are also sensitive; share the key only with the approved integration and review applicable privacy obligations. Passwords, verification tokens, NIN, DOB, and avatar storage IDs are not returned.

## CORS configuration

Set `INTEGRATION_CORS_ALLOWED_ORIGINS` to a comma-separated list of exact browser origins, with scheme and optional port and no path, for example:

```text
INTEGRATION_CORS_ALLOWED_ORIGINS=https://app.example.com,https://admin.example.com
```

An empty or unset value allows no browser origin. CORS permits browser behavior only; it is not authentication and does not prevent non-browser clients from making requests. Do not send this permanent API key from browser code. A browser application should call its own trusted backend, which holds the key and calls this endpoint.
