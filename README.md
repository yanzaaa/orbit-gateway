# Orbit gateway

[![CI](https://github.com/yanzaaa/orbit-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/yanzaaa/orbit-gateway/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

The open-source backend behind [Orbit](https://orbitchatbox.com), a Windows AI workspace built on OpenCode. It is a small Node.js service that:

- verifies **Supabase** sign-in tokens (JWKS, issuer, audience and role);
- routes OpenAI-compatible chat requests to an **allowlist of models** using server-side keys (Amazon Bedrock via API key, SigV4 or EC2 instance role, OpenRouter, NVIDIA NIM or any OpenAI-compatible API);
- enforces **per-user and global daily limits, concurrency limits and spending budgets** in SQLite;
- sells **Stripe** subscriptions and one-time credit packs, with verified webhooks and reconciliation;
- serves the **public website**, pricing, legal pages, support form and CAPTCHA page, and can export them as a static site for Netlify or any CDN.

The desktop app lives in [yanzaaa/opencode-workspace-desktop](https://github.com/yanzaaa/opencode-workspace-desktop).

## Quick start

Requires Node.js 24+.

```bash
git clone https://github.com/yanzaaa/orbit-gateway.git
cd orbit-gateway
npm ci
npm test
cp .env.example .env    # fill in your own values
node --env-file=.env server.mjs
```

The server listens on `127.0.0.1:8787` by default (`ORBIT_HOST` and `ORBIT_PORT` change this). `GET /healthz` is an unauthenticated liveness check.

### Docker

```bash
docker build -t orbit-gateway .
docker run -d --name orbit-gateway -p 8787:8787 --env-file .env -v orbit-data:/data orbit-gateway
```

Put it behind HTTPS (for example Caddy or a managed load balancer).

## Deploying

| Option | How |
| --- | --- |
| **AWS EC2** | `deploy/launch-ec2.sh` launches an instance with Docker, Caddy HTTPS and an instance role for Bedrock; `deploy/ec2-user-data.sh` provisions it. |
| **Render** | `render.yaml` is a Blueprint with a persistent disk at `/data`. |
| **Static site** | `node export-site.mjs site.config.json public/` writes the website (home, pricing, legal, support, verify) for Netlify or any static host. |

## Configuration

All settings are environment variables; [`.env.example`](.env.example) documents every one. The most important are:

| Variable | Purpose |
| --- | --- |
| `ORBIT_SUPABASE_URL` | Your Supabase project origin. |
| `ORBIT_MODELS_JSON` | Allowlisted models: public id, upstream model, base URL and key source. |
| `ORBIT_USER_DAILY_LIMIT`, `ORBIT_GLOBAL_DAILY_LIMIT` | Request limits per UTC day. |
| `ORBIT_*_DAILY_BUDGET_MICROUSD` | Optional spending budgets (requires per-model `reservationMicrousd`). |
| `ORBIT_STRIPE_SECRET_KEY`, `ORBIT_STRIPE_WEBHOOK_SECRET`, `ORBIT_PLANS_JSON` | Optional Stripe billing. |
| `ORBIT_SUPPORT_EMAIL`, `ORBIT_OPERATOR_NAME`, `ORBIT_LEGAL_JURISDICTION` | Shown on the legal pages. |

Keep every key in the server environment only, never in source, the desktop installer or chat. The full guide, including Bedrock IAM setup, budgets and billing events, is in the desktop repository's [docs/GATEWAY.md](https://github.com/yanzaaa/opencode-workspace-desktop/blob/main/docs/GATEWAY.md).

## API

| Route | Auth | Description |
| --- | --- | --- |
| `GET /healthz` | none | Liveness. |
| `GET /v1/models` | user | Models available to the account. |
| `POST /v1/chat/completions` | user | OpenAI-compatible chat, streaming supported. |
| `GET /v1/account` | user | Tier and today's usage. |
| `GET /v1/plans` | none | Public plan catalog. |
| `POST /v1/billing/checkout`, `/portal`, `/reconcile` | user | Stripe-hosted checkout and portal. |
| `POST /v1/billing/webhook` | Stripe signature | Entitlement updates. |

## Operating your own service

The legal pages are templates: have them reviewed for your jurisdiction. Request limits and budgets are safeguards, not guaranteed spending caps, so set provider-side limits and billing alerts. See [SECURITY.md](SECURITY.md) for the security model.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
