# Security Checklist for Production

Before going live, verify the following:

## Critical

1. **`.env` is never committed** — `.env` and `.env.*` are in `.gitignore`. Confirm `.env` is not tracked: `git status` should not list it.

2. **Strong `SESSION_SECRET`** — Set a 32+ character random string. The server exits if it's missing or weak in production.

3. **Rotate exposed secrets** — If `.env` was ever committed (or pushed to a repo), rotate all keys: `POLYGON_API_KEY`, `STRIPE_*`, `GOOGLE_SHEETS_PRIVATE_KEY`, and any passwords.

4. **`CORS_ORIGINS`** — In production, set this to your frontend origin(s), e.g. `https://profitsnipe.net`. Prevents unauthorized sites from using your API with user credentials.

## Recommended for Production

5. **Disable test user** — Set `DISABLE_TEST_USER=true` so `test@profitsnipe.net` cannot bypass the paywall. It will behave as a normal account (requires paid plan for premium features).

6. **Override admin credentials** — Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` via env so they differ from defaults. Never reuse the same password as the test account.

7. **`ALLOW_DESTRUCTIVE_CLEAR`** — Leave unset (or `false`) so the backtest/trades clear endpoints remain disabled. Only admins can call them when enabled, but they wipe data.

## What Cannot Be Bypassed via Inspect / DevTools

- **Plan checks** — Watchlist limits (3/10/999) are enforced server-side. Editing client JS cannot add more than your plan allows.
- **ORB panel** — `/api/orb-status` returns 403 for starter plans. The server validates plan on every request.
- **Auth** — Sessions are httpOnly, sameSite cookies. No tokens in localStorage that could be tampered with.
- **Plan upgrades** — `PATCH /api/auth/plan` requires the Stripe webhook secret. Only Stripe (after payment) can upgrade plans.

## Server-Enforced Plan Limits

- **Alert visibility** — `/api/trades` returns only the first N alerts per plan (3 starter, 10 pro, 999 premium). Editing client code cannot reveal more.
- **Watchlist size** — Enforced on `POST /api/watchlist`.
- **ORB panel** — `GET /api/orb-status` returns 403 for starter plans.
