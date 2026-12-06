# Contributing to the Orbit gateway

Thanks for helping! Please read the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

```bash
npm ci
npm test
```

Tests use `node --test` with mocked identity, upstream and Stripe endpoints; no accounts or keys are needed.

## Guidelines

- **Never commit secrets** or real user data. Use synthetic values in tests (for example `sk_test_synthetic`, `whsec_synthetic`).
- Keep dependencies minimal. The service intentionally uses Node built-ins plus `jose` and `stripe`.
- Add or update tests for any behavior you change, especially auth, limits, budgets and billing.
- Document new environment variables in `.env.example` and the README.
- Security issues go through [SECURITY.md](SECURITY.md), not public issues.

## Pull requests

1. Fork and branch from `main`.
2. Run `npm test` and `docker build .`.
3. Open the PR and fill in the template.

By contributing, you agree your contributions are licensed under the [MIT License](LICENSE).
