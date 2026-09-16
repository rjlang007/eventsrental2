# Security Hardening Pass

Status of every item from Section 6 (Non-Functional Requirements) and
Phase 5 item 14 of the roadmap. Re-run this checklist before going live
with real customers and real money.

## Application-level security

- [x] Passwords hashed with bcrypt (cost factor 12), never logged, never returned in any API response.
- [x] Role-based access control enforced server-side on every route (`middleware/auth.js`) - verified by direct route inspection, not just hidden UI.
- [x] File uploads validated for MIME type, file signature, and size cap; stored outside the public web root for payment proofs and served only through an authenticated, ownership-checked route (`routes/payments.js`).
- [x] Rate-limited login (5 failed attempts → 15 min lock) in `routes/auth.js`, plus a global 300-req/15-min ceiling on every route in `server.js`.
- [x] Parameterized queries throughout - every `pool.query()` call in this codebase uses `$1, $2...` placeholders, never string concatenation.
- [x] Dependencies audited - `npm audit` reported 7 issues (1 critical, 4 high, 2 moderate) in `tar`/`nodemailer`/`uuid` transitive deps; fixed via `bcrypt` 5→6, `nodemailer` 6→9, `node-cron` 3→4. `npm audit` now reports 0 vulnerabilities. Re-run `npm audit` periodically - this is a point-in-time check, not a permanent guarantee.
- [x] Session tokens expire (15-min access token) and are invalidated on logout (refresh token deleted from `sessions`).
- [x] HTTPS redirect enforced when `NODE_ENV=production` (assumes TLS termination at a reverse proxy - see deployment notes below).
- [ ] **CSRF protection** - not needed as currently built: this is a stateless bearer-token API (Authorization header), not cookie-based sessions, so CSRF doesn't apply. **If you later switch the frontend to store the access token in a cookie instead of memory/localStorage, add CSRF middleware at that point** - the two changes go together.
- [x] **Admin 2FA** - TOTP authenticator-app setup, challenge login, enable, and disable flows are implemented in `routes/auth.js`. Enable it for every admin/superadmin account before production use.

## Data handling

- [x] No ID images ever uploaded or stored anywhere in the schema - `bookings.id_held` is a text description only ("Driver's License"), per the physical-collateral-only design.
- [x] XSS: all user-generated text (chat messages, reviews, notes) is rendered via `.textContent` in `public/app.js`, not `innerHTML` - confirm this stays true if the frontend is ever rewritten in a framework that defaults differently.
- [x] Secrets live in `.env` (gitignored), never hardcoded - see `.env.example` for the required keys.
- [x] Soft deletes (`deleted_at`) on `users` and `bookings` so history/audit trail survives a deletion request.

## Data integrity & audit

- [x] Foreign keys enforced throughout the schema - no orphaned bookings/earnings possible.
- [x] Availability re-validated server-side at booking submission (`checkAvailability` in `routes/bookings.js`), not trusted from the frontend.
- [x] Delivery approval safety gate: delivery bookings require an admin location review marked `safe` before confirmation; the decision and notes are audited.
- [x] `audit_log` written on every price change, booking approval/rejection, payout, and damage-status change.

## Backups

- [x] `scripts/backup.sh` - daily `pg_dump`, gzip, 30-day local retention, with an S3-upload hook ready to uncomment once you pick a provider.
- [x] `scripts/restore-test.sh` - restores the latest backup into a **separate scratch database** so you can actually verify a backup works, per Section 6's "test restoring a backup at least once before going live."
- [ ] **Action needed from you**: run `restore-test.sh` once before launch, schedule `backup.sh` (`0 2 * * *`), configure `CORS_ORIGIN`, and complete one end-to-end test booking.

## Before going live - do these once, by hand

1. Fill in a real `DATABASE_URL` in `.env` (user/password/host for your actual Postgres instance) - a fresh `JWT_SECRET` is already generated and ready to use.
   **If you ever ran this project from an earlier copy where `.env` had a real DB password checked in, rotate that password - don't just edit the file.**
2. Set `NODE_ENV=production` on your host so the HTTPS redirect activates.
3. Run `scripts/restore-test.sh` against a scratch DB to confirm backups are actually restorable.
4. Review `business_settings` (`PATCH /settings/business`) and lock in real deposit %, damage deposit, and fee numbers - see the Open Items list in the README.
5. Do one full test booking end-to-end with your own account + a fake customer, per the roadmap's practical tip.
