# Public Legal Document Proxy

Estate Server exposes the published Portfolio legal documents under its own API origin:

```http
GET /api/public/apps/:slug/legal-documents
GET /api/public/apps/:slug/legal-documents/:type
```

These endpoints are public so an app can display policies before a user signs in. Supported types are `terms`, `privacy`, `cookies`, `safety`, `refunds`, and `other`. Estate returns the Portfolio standard response envelope with only the public `app`, `documents`, or `document` fields. Portfolio's public API provides only currently published versions; drafts, revision history, and admin metadata are not returned.

The `:slug` must exactly match a unique `portfolioAppSlug` configured in `PORTFOLIO_APP_INTEGRATIONS_JSON`. Estate uses that trusted mapping to select `portfolioApiBaseUrl` and constructs a request to Portfolio's existing `/api/public/apps/:slug/legal-documents` endpoint. Unknown or unconfigured slugs return `404`. The route never accepts a client-supplied upstream URL, does not require an integration key, and sends `Cache-Control: no-store`.

Estate limits each client to 60 reads per minute. Upstream requests use a 10-second timeout, a 1 MiB response limit, and disabled redirects. Portfolio `404` responses remain `404`; network failures return `503`; rejected or invalid upstream responses return `502`.
