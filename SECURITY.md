# Security

## Reporting a vulnerability

Please **do not open a public issue**. Report privately via [GitHub private vulnerability reporting](https://github.com/yanzaaa/orbit-gateway/security/advisories/new) or email **support@orbitchatbox.com** with "Security" in the subject. Never include real keys or personal data. We aim to acknowledge reports within 3 business days.

Supported versions: `main`, which is what the hosted service runs.

## Security model

- User requests must carry a valid Supabase access token (verified against JWKS, issuer, `authenticated` audience and role); anonymous users are rejected.
- Only allowlisted models and standard chat fields are forwarded; upstream URLs are fixed by the operator.
- Provider, AWS and Stripe credentials live only in the server environment. On EC2, prefer an instance role (`ORBIT_AWS_CREDENTIALS=instance`).
- Stripe webhooks are signature-verified, and entitlements are derived from Stripe's current server-side state, never from client claims.
- Limits, concurrency caps and reservation budgets reduce abuse and cost but are **not** guaranteed monetary caps.
- SQLite suits a single instance; protect the data volume and operator access. `entitlement-admin.mjs` is a local operator tool, not a public API.
