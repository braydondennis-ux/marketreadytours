# MarketReady Tours — open items

**December 12 Stripe follow-ups** (see the December 12 section of `HANDOFF.md`):
- Delete the unused Clover secrets from Secret Manager once the bank confirms the account is
  closed.
- Cancelling a tour took 18.5 seconds in production. The dialog now says to stay on the page,
  but the time has not been broken down; this is the same whole-database transaction named in
  the November 23 priority below.
- The price a sponsor pays comes from the signed pay link, not from the sponsor record. A link
  made before a plan change charges the old amount for as long as the link is valid.
- 39 past sponsors are marked unpaid. Not verified; likely paid outside the app.
- A refund issued by hand in the Stripe dashboard is not reflected in the app.

_Updated 2026-10-29. Production is live; see `CLAUDE.md` for what you are cleared to do._

Verified items note how they were confirmed, so nobody has to re-derive it.

**November 19 sponsor cancellation follow-up:** Retained cancellation, payment-reference
acknowledgment, organizer email and refund-resolution tasks are implemented; release verification
is in progress. See TOUR-CANCELLATION-2026-11-19.md. Future work: provider-verified refund state,
exact Clover transaction deep links where available, and authorized sponsor cancellation notices.
No automatic refunds or chargeback responses. Off-platform cancellations remain undetectable.
Tour saves, cancellations and payments no longer rewrite the database root (`functions/lib/tour-state.js`); once production shows the lower memory use, reconsider the 1 GiB `atomicWriteOptions`.

**October 29 health follow-ups:** Monitor recurrence of the transient submitRating database
 disconnect (observed retry saved within four seconds; all 139 submission receipts complete).
 Five historic generic browser promise failures cannot be attributed from retained diagnostics.
 Fixed-category diagnostics and share/favorite failure handling are now implemented and tested. Evaluate read-only
 provider delivery visibility: existing Resend credential is send-only, so outbox receipts cannot
 establish inbox delivery. See HEALTH-CHECK-2026-10-29.md. The old Sonoran duplicate is absent
 from today's snapshot; no audit deletion was made. Duplicate-prevention work remains deferred.


**October 23 reliability release:** See RELIABILITY-RELEASE-2026-10-22.md and PR #1.
All 25 repository-owned backend functions are updated and verified; 30 functions remain ACTIVE.
Narrow reminder access hardening and seven sponsor URLs are live. The single Erik-only test
email reached Inbox. Source CI passed; the web release uses the full same-commit Pages gate.
Duplicate prevention and existing Sonoran duplicate stops remain explicitly deferred by Erik.
Do not silently enable address-based duplicate prevention in this release.

**October 22 full reliability audit:** See `RELIABILITY-AUDIT-2026-10-22.md` for evidence
and repair acceptance criteria. First priorities: await failed inline/admin saves, prevent
Create Tour duplicates beyond the 1.5-second guard, review Sonoran Showcase's repeated
32644 North 40th Place (stops 3/6), and gate deployment on full validation plus real browser
workflows. Review dependency advisories; repair sponsor URL aliases; reduce historical request
photo downloads. No customer records were changed. The new local snapshot audit detects
projection/rating drift, reminder backlog/missing plans and duplicate upcoming properties.

**October 22 backend incident follow-up:** Listing saves recovered and an authenticated
Norterra save persisted in both projections. The Cloud Run startup failure's root cause is
unconfirmed; other affected functions recovered without changes. Investigate recurrence and
the earlier paired successful/conflicting save requests separately. Preserve Auth/App Check.
See HANDOFF.md for revisions, probes and verification limits. Direct backend uptime checks
and refresh-safe admin listing drafts are now added; see BACKEND-RECOVERY.md. Authenticated
synthetic database checks and independently proven standby recovery remain future work.

**Mobile audit, October 10:** See `MOBILE-AUDIT-2026-10-10.md`. iPhone Safari simulator
and 320/430px browser audit found and fixed keyboard/rating/draft/retry issues; 129 tests and
14 isolated tour workflow scenarios passed. Complete physical iPhone camera/HEIC, weak-cellular,
background/resume, installed Home Screen, accessibility and full intake/sponsor flow checks.
Do not equate simulator success with every device guaranteed. Test notifications only to Erik.

**October 9 email deliverability, OPEN:** Lisa Payne confirmed missing messages were in spam.
All seven messages to her show Delivered; do not equate delivery with inbox placement.
Resend domain UI confirms SPF/MX and DKIM Verified; DNS has DMARC `p=quarantine` with relaxed
alignment. Lisa's actual summary Insights flags `noreply@marketreadytours.com` and the footer
`mailto:marketreadytours@gmail.com` as two Needs Attention items. DMARC, plain text and body size
are under Doing Great. These are recommendations, not a confirmed filtering cause.
Sending code supports Reply-To but the transactional call does not supply it. Next: verify a
working monitored address on marketreadytours.com before aligning From/Reply-To/footer, obtain
Lisa's original spam-message headers to check received authentication results, and prepare a
Resend deliverability support case using the known provider IDs. No support message sent.
Do not infer current tracking status from the new tracking-subdomain form: its checkboxes are
creation defaults. Insights lists tracking checks under Doing Great but expanded copy mentions
shared tracking, so actual settings/received message need verification before changing anything.
No production DNS, sender, tracking or notification-frequency changes have been made. Keep per-rating
notifications until the product behavior is explicitly agreed; fewer emails is not a proven fix.

**Mailgun / branded sender, deferred at Erik's request October 10:** Braydon must add and
verify `tours@marketreadytours.com` forwarding to `marketreadytours@gmail.com` in Mailgun.
Preserve existing inbound routes and MX records. The prepared sender/Reply-To/footer change
is saved in `patches/branded-email-identity.pending.patch`, not active function source.
Apply it only after receipt is verified, rerun checks, deploy the existing affected functions
by name, and verify an Erik-only message. No email configuration was changed or deployed.

**Landing page return, October 10, DONE:** release `e83443f` deployed; CI and Pages green. `MRT_LANDING: "1"` restores
marketing on mobile and desktop, app stays at `/app/`. Normal scrolling, prominent **Go to app**
buttons, and **Next tour** opens the specific app tour. Real hrefs work before JavaScript loads;
empty/failed tour feed falls back to the app. 123 tests/13 static checks passed. Chrome iPhone
16 emulation (393 x 852) verified visible CTAs and actual taps to the Sonoran Showcase tour
and app home. This is not physical iPhone/Safari testing. Live root/www and `/app/` verified after Cloudflare cache purge. Desktop and mobile-emulated
Next tour clicks open Sonoran Showcase; both mobile app buttons and normal scrolling verified.
See `HANDOFF.md` for release evidence.

**October 9 audit complete:** seven-stop version 18 tour verified. Admin summary permission,
favorites reload, full PDF reports, private-note saves and organizer route copies repaired.
Client `fdb5911` CI/Pages green. Refreshed share page deployed as Cloudflare worker version
`3875a9ad`; current public details/photo, mobile layout and app link verified. Erik-only test
email verified in Inbox with complete evaluations. No production test data or agent email.
Physical iOS, live payment and external campaign actions were not exercised. Detailed evidence
and limits: `HEALTH-CHECK-2026-10-09.md`.

**October 8 follow-up:** the missing-evaluations email defect is repaired (`8979b99`); all 32
85085 evaluations are saved. Backend deployment and verification are in `HANDOFF.md`.
Erik subsequently authorized the corrected reports: sent all five through the live Post-Tour
Follow-Up action October 8 at 20:02 Phoenix time. Resend confirmed all five Delivered, and
Greg's report was inspected for complete evaluation content. No resend remains pending;
see `HANDOFF.md` for evidence. Do not repeat the batch without a new request.

---

## ✅ 1. Legacy `mrt_tours` PII exposure — CLOSED 2026-08-13 (M5)

Until 2026-08-13 an unauthenticated request to
`https://marketready-tours-default-rtdb.firebaseio.com/mrt_tours.json` returned 35 tours, 38
unpaid sponsors with name + email + phone, 33 tour access codes and 84 distinct agent emails.
**The node has been deleted.** That request now returns `null`.

**The read rule stays permissive on purpose — do not tighten it.** The rollback build
(`cd6f980`) performs no authentication at all, so requiring auth would make a rolled-back site
load nothing. `scripts/production-cutover.test.mjs` asserts `.read: true` deliberately. Absence
of the data closes the exposure; the permissive rule preserves rollback.

Rollback was rehearsed against the real post-delete state: `rebuild-legacy-mrt-tours.mjs`
reports the node absent and reconstructs all 36 tours in original array order. Recovery paths:
that script (current data), `.mrt-backups/mrt_tours-2026-08-13/` (the node exactly as deleted),
and the 2026-08-10 cutover snapshots.

**Still true — two rules files.** `database.rules.transition.json` is what production runs;
`database.rules.json` is the stricter target state and is NOT deployed; `firebase.json` points
at the strict one. So `firebase deploy --only database` would publish the strict rules and break
rollback readability without breaking the live site. Know which file you are shipping.

## ✅ 2. Tour reminders — CLOSED 2026-08-25

Rewritten against RTDB and now created from the tour itself rather than only from listing
approvals. `HANDOFF.md` has the full behaviour table and the four invariants that keep an agent
from being emailed twice. The September 10 health check verified the final **16 reminders
across 8 listings** for the September 2 tour: all sent, zero failed attempts, and one successful
log event per reminder. This verifies the send path, not inbox delivery or opens. See
`HEALTH-CHECK-2026-09-10.md`; this was not re-audited September 29.

The three legacy senders stay **`PAUSED`** and target Firestore, which is not enabled on this
project. Their source is not in this repo. Leave both locks in place.

---

## 🟠 3. Callable errors surface as an opaque `INTERNAL` 500

Every callable validates with `cleanText(value, max, label, required)`, which throws a plain
`TypeError` when a required field is missing. Firebase turns any non-`HttpsError` into
`INTERNAL`, so the user sees a red `INTERNAL` banner and the real reason is only in Cloud
Logging.

This is what made the tour-deletion bug (fixed 2026-08-13) take log-diving to diagnose rather
than being self-evident from the UI. Converting `cleanText` to throw
`HttpsError("invalid-argument", ...)` would surface the field name to the user. It touches every
callable, so it deserves its own change.

---

## 🟠 4. Audit remaining direct writes and user-visible acknowledgment

The October 22 audit reproduced an inline listing editor claiming success before a rejected
save resolved. Reorder/remove, sponsor, contact-sync and campaign handlers also contain
unawaited onUpdateTour calls. Audit active secure paths separately from fenced legacy code;
the older count of 19 direct writes is not a fresh active-path inventory. See R1 in the audit.
The Synced pill is not proof that the last edit reached the database.

## 🟠 5. Secure writes are per-tour; projection reconciliation remains open

The whole-collection last-write-wins problem described here was the legacy production path.
Current secure saves use a per-tour transaction with expectedVersion and reject stale edits.
Today's 44 private/public projections and all evaluation aggregates matched. The isolated
preflight also rejected stale writes. Do not describe the live path as still replacing every tour.

Remaining concerns are unawaited UI saves, shared-object mutation during reorder, and the
separate private/public writes in saveTour. If the public write fails after private commit,
reconciliation is needed. Full-root listeners also need pagination as history grows. See the
October 22 audit, including failure reproduction and the repeatable snapshot checker.

---

## 🟡 6. Smaller open items

- **Create-tour guard defect confirmed October 22.** A delayed first save followed by a
  second click after 1,500 ms issues two distinct tour IDs in an isolated reproduction.
  Hold the guard through completion and retain the draft ID across uncertain retries. The inverted uptime-alert condition
  was reverified and repaired October 8: failed-check count now `> 0` for five minutes, with the
  existing notification channels preserved. See `HEALTH-CHECK-2026-10-08.md`. The separate
  admin-delete permission mismatch was resolved September 11 in `8eab1cf`. Historical duplicate
  tour records are not authorization to delete anything now. Original audit: `HEALTH-CHECK-2026-09-10.md`.

- **Square still posts webhooks at production.** `squareWebhook` took 35 signed-but-rejected
  POSTs in the 7 days to 2026-08-22, all HTTP 403, all from Square's own IP `34.202.99.168`
  (`Square Connect v2`), roughly every 1-4 hours. Rejection is correct — payments moved to
  Clover, then to Stripe in December 2026 — but the webhook subscription was never removed on Square's side, so each hit
  cold-starts a container for nothing. Remove the subscription in the Square dashboard.

- **Refunded sponsors stay publicly visible.** Marking paid is what publishes a sponsor; a
  refund does not unmark them, whether issued automatically on cancellation or by hand in
  Stripe. (Under Clover, voids sent no webhook either. Verified 2026-08-11.)
- **Email footer says `marketreadytours@gmail.com`.** Should be a domain address.
- **Purge-on-deploy is dormant.** `.github/workflows/pages.yml` has the step; it no-ops until
  `CLOUDFLARE_ZONE_ID` and `CLOUDFLARE_API_TOKEN` exist as repository secrets. Setting those
  needs **admin** on `braydondennis-ux/marketreadytours` — Erik has push/triage only, so this
  needs Braydon. Until then, purge by hand in the Cloudflare dashboard.
- **Two of three account emails are untested end to end.** Forgot-password was verified with a
  real send on 2026-08-12. The new-member invite (`createAdmin`) and the admin-triggered reset
  (`sendAdminPasswordReset`) share the same sending path but no real message has gone through
  either. The first person invited is currently the test — when they are, also confirm the
  invite's "sign in" link (`/#/login`, changed 2026-09-26) opens the sign-in screen.
- **M7** — verify the legacy send-email Cloud Function authenticates its caller. Partly
  evidenced: since 2026-08-14 every `sendEmail` hit has been a bot probe rejected with 403
  (Netcraft, Amazonbot, spoofed-iOS scanners), and no function has fallen back to it. The live
  client does not reference it at all.
- **`mrt_reminders` is indexed on `nextAttemptAt` only.** Fine for everything today —
  reconciliation looks rows up by derived id rather than querying — but an admin view that lists
  reminders by tour would need `tourId` added to `.indexOn`, in
  `database.rules.transition.json`, which is the file production actually runs.
- **Terminal reminder rows are never deleted.** They are parked at `nextAttemptAt`
  9999-12-31 so the worker cannot see them, which is correct, but the node grows forever. Not
  urgent at ~12 rows per tour; revisit if it reaches thousands.
- **L5** — no captcha on public intake forms (rate limiting and a honeypot are in place).
- **`createCheckoutSession` 404s.** The live legacy site calls it; it is deployed nowhere and
  exists in no source. Pre-existing.

---

## 🟡 7. Landing page follow-ups (live since 2026-09-26)

- **No real reviews or testimonials.** The competitor (besthomeontour.com) leads with "5.0 · 336
  Google reviews" next to its main button; we have nothing equivalent. Real agent quotes are the
  single biggest conversion gap. Nothing was fabricated to fill it.
- **Listing photos need Braydon's OK.** The hero wall and leaderboard reuse photos that agents
  submitted to promote a listing on a tour. Addresses are never shown, but the reuse itself is
  his call.
- **Unconfirmed claims to check with Braydon:** that listing agents actually receive a
  feedback report, and that the seller only sees it if the agent shares it (both appear in the
  page's copy and FAQ). Listing-agent pricing is not stated anywhere on the page.
- **Possible next step:** a shorter multi-step listing form in place of the app's current
  one-page `#/request` form.

---

## ✅ 8. Property address lookup — CLOSED 2026-09-29

Lou's report was reproduced as Google's `RefererNotAllowedMapError` at `/app/`. Commit
`8047d3f` switches the loader to the existing production project browser key. Pages deployment,
validation CI, all 97 local tests and 13 static checks passed. Chrome computer-use checks
verified suggestions and address details in both public List Home and the signed-in admin
Add Listing form. Listing details accepted input and Add Listing became enabled.

The test entry was canceled with the tour still at 0/8 listings. **Final saving, photo upload
and Lou's own account were not tested.** Add Listing saves immediately, so do not click it
with a dummy property on a live tour. If the issue recurs, collect the exact address and
whether failure occurs during lookup or saving. See the September 29 section of `../HANDOFF.md`.

**Follow-up:** a later log review confirmed four failed saves after the lookup repair; the
address-only test did not cover persistence. Missing sponsors after an RTDB round trip caused
`saveTour` to write `undefined`. Fix `d43c919` passed 98 unit tests, 13 checks, the full local
emulator workflow including first-listing persistence, and CI. Only `saveTour` was deployed;
revision `savetour-00009-luv` is ACTIVE, with the inventory unchanged at 30 functions.
**October 1 live browser check:** the same tour now has four saved properties. The identity
of the person who added them was not established. See the first-listing section of
`../HANDOFF.md` for the failure timeline and deployment evidence.

---

## ✅ 9. Embedded tour map in the ocean — CLOSED 2026-10-01

All four property lookups were rejected because Geocoding was missing from the production
project/key configuration after the September 29 switch. Enabled Geocoding and appended it
to the key's API targets, preserving all prior restrictions. Chrome verified four numbered
pins and the driving route on the live 85085 tour. Client patch `a8f2198` handles failed,
partial and stalled lookups without displaying empty ocean bounds. Seven regression tests;
105 tests and 13 checks passed. See the October 1 section of `../HANDOFF.md`.

---

## Known behaviour worth a decision (not bugs)

- **Favourites are global, not per-user.** `mergeSharedIntoTours` collapses a listing's
  favourites with `.some(Boolean)`, so a heart shows filled if *anyone* favourited it, and you
  cannot un-favourite someone else's. Fine if the heart means "the group liked this"; wrong if
  it is meant to be personal.
- **Buyer Est. / Seller Est.** both pointed at the bare marketing homepage. Greyed out and
  labelled "Work in progress" pending real destinations.
- **Braydon-dependent:** does anyone read `payments@marketreadytours.com`? Mailgun account
  access. Repository admin (see above).

- October 9 browser audit completed after reconnect; see HEALTH-CHECK-2026-10-09.md for fixes and limits. Refresh old /t/:tourId share page next, per Erik.
