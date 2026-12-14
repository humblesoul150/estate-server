# Subscription Tier Reads

## Estate app endpoint

`GET /api/users/me/subscription-plans`

The endpoint requires the user's normal Bearer JWT. It derives the Portfolio app from the authenticated user's `portfolioAppId`; the request does not accept a client-supplied app ID. When exactly one Portfolio app is configured, unassigned users are associated through the existing app-resolution helper. With multiple configured apps, an unassigned user receives `409 APP_ASSOCIATION_REQUIRED`.

Estate reads the app's Active tiers server-to-server from Portfolio and returns:

```json
{
  "success": true,
  "plans": [
    {
      "id": "65aabbccddeeff0011223344",
      "name": "Pro",
      "interval": "Monthly",
      "price": 9.99,
      "currency": "USD",
      "status": "Active",
      "limits": ["5 team seats"]
    }
  ]
}
```

Only Active plans are returned, ordered oldest to newest by creation time. The endpoint sends `Cache-Control: no-store`; Portfolio credentials are never included in the response. Estate uses the same per-app `portfolioApiKey` as its other Portfolio requests. Grant that credential `plans:read`; a missing app integration returns `503`, an invalid/missing app association returns `409`, upstream network/configuration failures return `503`, and a rejected or invalid upstream response returns `502`.

## Portfolio configuration

Grant `plans:read` to the existing `portfolioApiKey` credential in Portfolio's app Overview. Estate sends that same key for tier reads and subscription operations. The older optional `portfolioPlansApiKey` config field is retained for compatibility but is no longer used for tier reads. Keep credentials only in Estate's server-side secret configuration, never in the browser or a client app.

Portfolio's service endpoint is `GET /api/integrations/plans`, authenticated with `X-API-Key`. The credential is bound to one Portfolio app, and the server derives that app identity from the credential. Portfolio returns only that app's Active plans and rate-limits reads to 60 requests per minute.

## Subscription workflow

Estate exposes authenticated user endpoints:

```http
POST /api/users/me/subscriptions
Authorization: Bearer <estate-user-jwt>
Idempotency-Key: <unique-request-key>
Content-Type: application/json

{"planId":"<active-portfolio-plan-id>"}
```

```http
GET /api/users/me/subscriptions/current
GET /api/users/me/subscriptions/history?limit=20&cursor=<subscription-id>
Authorization: Bearer <estate-user-jwt>
```

```http
POST /api/users/me/subscriptions/:subscriptionId/plan-change
Authorization: Bearer <estate-user-jwt>
Idempotency-Key: <unique-request-key>
Content-Type: application/json

{"planId":"<active-portfolio-plan-id>"}
```

Estate derives the user ID from the authenticated JWT and the app ID from that user's app association; the client may submit only the selected `planId`. Estate proxies requests to Portfolio using the same per-app `portfolioApiKey` used by its other integration calls. Grant that existing key `plans:read`, `subscriptions:read`, and `subscriptions:write` in Portfolio's app Overview; this does not rotate the secret. No Portfolio integration key is returned to the mobile app.

Portfolio owns the canonical subscription record; Estate does not duplicate it in its local `user.subscription` references. The safe response includes the Portfolio subscription ID, status, payment state, plan snapshot, start/period/end dates, pending plan change, and change history. Subscriptions are currently activated without payment collection. Monthly/yearly records expire at period end; One-time records do not expire automatically. Current and history reads apply due expirations and scheduled downgrades lazily.

In development, plan changes apply immediately. Outside development, upgrades remain pending payment and downgrades take effect at the current period end. Configure positive tier ranks consistently across tiers with different billing intervals or currencies; unranked plans can only be compared by price when both use the same interval and currency. Partially ranked or otherwise incomparable tiers are rejected. Estate's authenticated endpoint never accepts a caller-supplied user or app ID.
