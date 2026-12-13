# MarketReady Tours — Security Status

_Updated 2026-10-22. **These controls are deployed and live in production.** The previous
version of this file said they were not; that was true until the 2026-08-10 cutover._

## Legacy `mrt_tours` exposure — CLOSED 2026-08-13 (M5)

Until 2026-08-13 an unauthenticated request to `mrt_tours` returned 38 unpaid sponsors with
name/email/phone, 33 tour access codes, and 84 distinct agent emails. **The node has been
deleted**; that request now returns `null`.

The read rule was deliberately left permissive and **must stay that way**. The rollback build
performs no authentication at all, so requiring auth would make a rolled-back site load nothing
— `scripts/production-cutover.test.mjs` asserts the permissive rule on purpose. Absence of the
data is what closes the exposure; the rule is what preserves rollback.

Rollback was rehearsed immediately after the delete: `scripts/rebuild-legacy-mrt-tours.mjs`
reconstructs all 36 tours in the original array order (which matters — legacy ratings are keyed
by array position). Backup of the node as deleted: `.mrt-backups/mrt_tours-2026-08-13/`.

## Implemented

- Canonical mutations run through authenticated Firebase Functions.
- Functions hard-block every project except `marketready-tours` and `marketready-tours-dev`.
- Admin authorization uses UID-scoped custom claims, not email keys or session storage.
- Anonymous Auth gives public users stable ownership for favorites, grants, ratings, uploads.
- Public/private tour and rating records are split. Public projections omit codes, contact data,
  campaign contacts, notes, raw feedback, and **unpaid sponsors** — `publicSponsor()` returns
  `null` for an unpaid sponsor, so the guarantee lives in the server projection, not the UI.
  Verified against live data 2026-08-13: a tour with 3 sponsors publishes only the 2 paid ones.
- Realtime Database and Storage default-deny Rules have emulator coverage. Verified live:
  `mrt_tours_private`, `mrt_sponsors`, `mrt_contact_requests`, and `mrt_listing_requests` all
  return 401 to an unauthenticated reader.
- Rating access requires a short-lived server grant derived from the tour code.
- Public intake has validation, a honeypot, per-user/IP rate limiting, idempotency, payload caps.
- Outbound email, Instantly, reminders, invoice creation, and payment state are server-owned.
- Opt-outs use expiring signed tokens; the email address is not accepted as authority.
- Sponsor payment status is set by a signature-checked webhook, not a UI toggle. Since
  2026-12-12 that is `stripeWebhook`: Stripe's `Stripe-Signature` header, HMAC-SHA256 over
  `` `${timestamp}.${rawBody}` ``, with a five-minute tolerance.
- Refunds are issued only by the server, only for a cancelled tour, and only for the payment
  recorded against that tour. The Stripe key is a restricted key.
- App Check is **enforced** on remote callables (`enforceAppCheck: !isEmulator`). Verified
  2026-08-12: an unattested caller gets `UNAUTHENTICATED`, and the request never reaches
  handler code.
- Account email links are single-use and short-lived, and exactly one sender issues each one —
  two senders would mean two oobCodes, and Firebase invalidates the earlier.
- Generated dependencies and `www/` are not version-controlled.
- Reminder sends are idempotent. Every send carries `Idempotency-Key: reminder/<id>`, stable
  across retries and distinct per reminder, and the payload is byte-stable so a retry dedupes
  rather than colliding. Without it a Resend timeout *after acceptance* retried as a fresh send,
  up to five copies to one recipient. Added 2026-08-22.
- Reminder rows have one source of truth. `approveListingRequest` previously minted rows keyed on
  the listing request id while `saveTour` keys on tour and listing id, so an approved listing
  would have owned two rows per offset and its agent been emailed twice. Unified 2026-08-25.
- Deleting a tour cancels its reminders in the same atomic update. Reminder rows live under
  `mrt_reminders`, not under the tour, so this does not happen for free.

## Secrets

Held in Google Secret Manager, bound to functions at deploy time. Never in source, never pasted
into chat — set them with `firebase functions:secrets:set`.

`MRT_RESEND_API_KEY` (send-only, so it cannot list past messages), `MRT_STRIPE_API_KEY`,
`MRT_STRIPE_WEBHOOK_SECRET`, `MRT_LINK_SIGNING_KEY`, the three Clover secrets (unused since
2026-12-12; delete once the account is closed), plus the Square Sandbox
values described in `docs/SQUARE-SANDBOX.md`.

`MRT_RESEND_API_KEY` is declared on shared email-capable `callableOptions`. Data-only
`saveTour` overrides secrets to an empty list as of October 22, so its startup does not depend
on the email secret. Email-sending callables retain the binding; regression tests cover both.
The original runtime startup incident's cause remains unconfirmed.

October 22 dependency audit found high/critical advisories in repository lockfiles. See
`docs/RELIABILITY-AUDIT-2026-10-22.md` R5 for verified versions, maintainer sources and scope.
This is not evidence of exploitation or proof of the production outage's cause.

## Configuration notes

- **API keys are referrer-restricted.** The browser key's allowlist must include
  `marketready-tours.firebaseapp.com`, or the Auth action page 403s and password reset links
  fail with "expired or already used" — a message that describes neither cause. This cost four
  wrong hypotheses in 2026-08. Any server-side call using that key must send a matching
  `Referer` header.
- Keep Maps keys restricted to the intended referrers and APIs.
- Add Apple App Attest/DeviceCheck for a production iOS release.
- SPF/DKIM/DMARC must resolve **DNS-only**. Firebase's DKIM records had never validated because
  `firebase1/2._domainkey` were Cloudflare-proxied and returned Cloudflare IPs.

## Outbound email blast radius

`MRT_OUTBOUND_ALLOWLIST=*` in production. The allowlist is a **development** guard and stops
nothing in prod — real recipients receive real mail. What bounds the blast radius is:

- No send site iterates over recipients except `processDueReminders`, which is capped at 100 rows
  per run and claims each row with a transaction, so a row is sent by exactly one worker.
- Retries are hard-bounded at 5 attempts, then `dead`.
- Bulk campaigns are **off**: `MRT_ALLOW_LIVE_INSTANTLY=false`, `MRT_INSTANTLY_API_KEY=disabled`.
- The three legacy Firestore senders are double-locked — schedulers `PAUSED` *and* the Firestore
  API not enabled on the project.
- `processRemindersNow` is admin-only and reuses the same claim, so repeated calls cannot
  double-send.

The four reminder invariants in `CLAUDE.md` Rule 5 are the rest of it. Weakening any of them is
a direct path to an agent receiving duplicate mail.

## Accepted constraints

- The UI is a large compiled inline script, so the static-host CSP still requires inline script
  support. A source-level rebuild is the path to a nonce/hash-only CSP.
- GitHub Pages serves no security headers, so the CSP in `vercel.json` applies only to Vercel
  previews. Not a regression — production never had them. Close it with a Cloudflare Transform
  Rule.
- Callable validation errors surface as opaque `INTERNAL` 500s rather than naming the bad field.
  See `docs/TODO.md` item 3.
