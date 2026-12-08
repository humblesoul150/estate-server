# External Feedback Integration

Estate Server forwards customer feedback to Portfolio through a durable delivery worker. Customer submissions are stored locally first; the worker retries transient delivery failures with bounded backoff.

## Configuration

Configure `PORTFOLIO_APP_INTEGRATIONS_JSON` in the Estate deployment secret manager. Each entry binds a Portfolio app ObjectId to its Portfolio API URL, Estate-to-Portfolio key, Portfolio-to-Estate key, and allowed scopes. Example:

```json
[
  {
    "portfolioAppId": "<portfolio-app-object-id>",
    "portfolioApiBaseUrl": "https://portfolio.example.com",
    "portfolioApiKey": "<app-scoped-estate-to-portfolio-key>",
    "estateApiKey": "<different-app-scoped-portfolio-to-estate-key>",
    "scopes": ["health:read", "users:read", "users:ban", "communications:read", "communications:write", "support:callback"]
  }
]
```

In the Portfolio app's Overview configuration, generate an inbound delivery credential with both `feedback:write` and `support:write` scopes. Copy its secret into Estate's `portfolioApiKey`. Configure the `estateApiKey` in the same app's Portfolio Overview API settings; this is the key used by Portfolio when calling Estate endpoints. Use separate high-entropy keys per app and direction. The Portfolio app ID is trusted configuration and is never accepted from the request body. Use HTTPS in production and keep all secrets out of source control and browser code.

New Estate accounts are automatically associated when exactly one Portfolio app is configured. The first Users export also associates existing unassigned accounts to that sole app, which is safe only when all Estate accounts belong to it. With multiple apps, an Estate administrator must assign each account through the authenticated `PATCH /api/users/integration-apps/users/:userId` endpoint using a configured Portfolio app ID. Unassigned accounts receive `APP_ASSOCIATION_REQUIRED` when submitting feedback or support cases. CORS Origin is not used to identify a tenant.

Legacy scalar integration settings are disabled unless `ESTATE_ALLOW_LEGACY_INTEGRATIONS=true` is explicitly set. Keep this migration-only switch enabled only while existing single-app credentials and callbacks are still in use, then unset it; legacy flows do not provide tenant isolation.

`FEEDBACK_DELIVERY_INTERVAL_MS` remains an optional worker scan interval; it defaults to `5000`.

## Delivery request

Estate Server sends:

```http
POST /api/integrations/feedback
X-API-Key: <dedicated-feedback-secret>
Idempotency-Key: feedback_<estate-feedback-id>
Content-Type: application/json
```

The body is:

```json
{
  "feedback": "Add a distance filter.",
  "datePosted": "2026-12-01T10:00:00.000Z",
  "userId": "<estate-user-id>",
  "userProfile": {
    "name": "Ada Lovelace",
    "email": "ada@example.com",
    "avatar": null
  }
}
```

The Portfolio server binds the API key to the app; do not add `appId` to the request. The sender accepts any `2xx` response. Portfolio returns `201` for a new record and `200` for an identical idempotent retry. Reusing an idempotency key with changed content returns `409` and is not retried. Network failures, timeouts, `408`, `429`, and `5xx` responses are retried with bounded backoff. The worker sends batches at a controlled interval.

Portfolio stores the entry as unread and unarchived. The App Management dashboard loads feedback and persists read/archive changes through Portfolio's admin API.
