"use strict";

const crypto = require("node:crypto");
const {initializeApp, getApps} = require("firebase-admin/app");
const {getAuth} = require("firebase-admin/auth");
const {getDatabase} = require("firebase-admin/database");
const {getStorage} = require("firebase-admin/storage");
const {logger} = require("firebase-functions");
const {defineSecret} = require("firebase-functions/params");
const {setGlobalOptions} = require("firebase-functions/v2");
const {onCall, onRequest, HttpsError} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {
  APP_TIME_ZONE,
  RATING_KEYS,
  campaignOffsetsBeforeTour,
  cleanText,
  escapeHtml,
  isValidEmail,
  localYmd,
  normalizeEmail,
  phoenixDateTimeMs,
  publicTourProjection,
  ratingAggregate,
  stableHash,
  validateRating,
} = require("./lib/domain");
const {
  cancelTourReminders,
  candidateReminderIds,
  reconcileTourReminders,
  planTourReminders,
} = require("./lib/reminders");
const {
  createSquareSandboxInvoice,
  sponsorPlanDetails,
} = require("./lib/square");
const {
  cloverPlanDetails,
  verifyCloverWebhook,
} = require("./lib/clover");
const {
  createStripeCheckoutSession,
  createStripeRefund,
  sessionRequiresFulfillment,
  verifyStripeWebhook,
} = require("./lib/stripe");
const {ensureBranded} = require("./lib/email");
const {sendViaResend, DEFAULT_FROM} = require("./lib/resend");
const {deliverEmailJob, emailJob} = require("./lib/outbox");
const {buildEvaluationEmail} = require("./lib/evaluation-email");
const {sponsorsWithFunds, sponsorRemovalBlocked} = require("./lib/sponsor-safety");
const {refundTasks, cancellationPreview, cancellationMessage} = require("./lib/cancellation");

if (!getApps().length) initializeApp();

const REGION = "us-central1";
const REMOTE_PROJECT_SERVICE_ACCOUNTS = Object.freeze({
  "marketready-tours-dev": "firebase-adminsdk-fbsvc@marketready-tours-dev.iam.gserviceaccount.com",
  "marketready-tours": "191980265978-compute@developer.gserviceaccount.com",
});
const configuredProject = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "";
setGlobalOptions({
  ...(REMOTE_PROJECT_SERVICE_ACCOUNTS[configuredProject]
    ? {serviceAccount: REMOTE_PROJECT_SERVICE_ACCOUNTS[configuredProject]}
    : {}),
});
const INSTANTLY_WEBHOOK_SECRET = defineSecret("MRT_INSTANTLY_WEBHOOK_SECRET");
const SQUARE_WEBHOOK_SECRET = defineSecret("MRT_SQUARE_WEBHOOK_SECRET");
const SQUARE_WEBHOOK_URL = defineSecret("MRT_SQUARE_WEBHOOK_URL");
const SQUARE_ACCESS_TOKEN = defineSecret("MRT_SQUARE_ACCESS_TOKEN");
const SQUARE_LOCATION_ID = defineSecret("MRT_SQUARE_LOCATION_ID");
/* Stripe Checkout — the production sponsor payment path as of the December 2026 migration.
   MRT_STRIPE_API_KEY is a RESTRICTED key (rk_live_…) that can only write Checkout Sessions.
   MRT_STRIPE_WEBHOOK_SECRET is the whsec_ value Stripe shows when the stripeWebhook endpoint
   is registered, so it is set after that function is first deployed. Square stays
   sandbox-only. */
const STRIPE_API_KEY = defineSecret("MRT_STRIPE_API_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("MRT_STRIPE_WEBHOOK_SECRET");
/* Clover no longer starts checkouts. cloverWebhook and its secret stay only so a checkout
   opened before the switch can still be recorded; remove both once Clover is closed. */
const CLOVER_WEBHOOK_SECRET = defineSecret("MRT_CLOVER_WEBHOOK_SECRET");
/* Resend — the transactional email sender, replacing the legacy Gmail SMTP path. */
const RESEND_API_KEY = defineSecret("MRT_RESEND_API_KEY");
const runtimeParam = (name) => ({value: () => process.env[name] || ""});
const INSTANTLY_API_KEY = runtimeParam("MRT_INSTANTLY_API_KEY");
const OUTBOUND_ALLOWLIST = runtimeParam("MRT_OUTBOUND_ALLOWLIST");
const TRANSACTIONAL_EMAIL_URL = runtimeParam("MRT_TRANSACTIONAL_EMAIL_URL");
/* Legacy link-signing value. It was a guessable placeholder in production, so it no longer
   signs anything. It is still ACCEPTED for opt-out links only, so unsubscribe links in mail
   already sent keep working; forging one can at worst opt an address out. */
const SIGNING_SECRET = runtimeParam("MRT_SIGNING_SECRET");
const LINK_SIGNING_KEY = defineSecret("MRT_LINK_SIGNING_KEY");
/* Opt-out links live 180 days, so no genuine legacy-signed link can expire after this.
   2026-12-12 cutover + 180 days; past it the legacy value is accepted for nothing. */
const LEGACY_OPT_OUT_SUNSET_MS = Date.UTC(2027, 5, 11);

/* Fails closed: a missing or short key must never sign or verify a link. */
function linkSigningKey() {
  const key = String(LINK_SIGNING_KEY.value() || "");
  if (key.length < 32) throw new HttpsError("failed-precondition", "Link signing is not configured.");
  return key;
}

const isEmulator = process.env.FUNCTIONS_EMULATOR === "true";
const callableOptions = {
  region: REGION,
  // HTTPS callables must be reachable at Cloud Run before Firebase Auth and App Check
  // can enforce application-level access inside the callable protocol.
  invoker: "public",
  enforceAppCheck: !isEmulator,
  cors: true,
  /* Shared by email-capable callables: ten different call sites reach
     sendTransactionalEmail, and a missing secret surfaces only at runtime when someone tries
     to send. Data-only saveTour overrides this list so email-secret availability cannot
     prevent a listing-save container from starting. */
  secrets: [RESEND_API_KEY],
};

// Atomic multi-location writes temporarily hold the database tree plus SDK transaction
// copies. Production deleteTour exceeded 256 MiB on 2026-11-19. Give these writers
// headroom and prevent overlapping requests from multiplying that memory within a process.
const atomicWriteOptions = {memory: "1GiB", concurrency: 1};

function projectId() {
  return process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "";
}

function assertSafeProject() {
  const current = projectId();
  if (isEmulator) return;
  if (!Object.hasOwn(REMOTE_PROJECT_SERVICE_ACCOUNTS, current)) {
    logger.error("Blocked MarketReady mutation outside an approved project", {projectId: current});
    throw new HttpsError(
      "failed-precondition",
      "This build is restricted to an approved MarketReady project.",
    );
  }
}

function assertAuthenticated(request) {
  if (!request.auth?.uid) throw new HttpsError("unauthenticated", "Authentication is required.");
  return request.auth.uid;
}

function assertAdmin(request, superOnly = false) {
  const uid = assertAuthenticated(request);
  const role = request.auth.token?.mrtRole;
  if (!["super", "admin"].includes(role) || (superOnly && role !== "super")) {
    throw new HttpsError("permission-denied", "Administrative access is required.");
  }
  return {uid, role};
}

function assertRequestId(value) {
  const requestId = cleanText(value, 128, "requestId", true);
  if (!/^[a-zA-Z0-9_-]+$/.test(requestId)) {
    throw new HttpsError("invalid-argument", "requestId contains unsupported characters.");
  }
  return requestId;
}

function publicError(error, fallback = "The request could not be completed.") {
  if (error instanceof HttpsError) return error;
  logger.error(fallback, error);
  return new HttpsError("internal", fallback);
}

async function idempotent(scope, uid, requestIdValue, work) {
  const requestId = assertRequestId(requestIdValue);
  const key = stableHash(`${scope}:${uid}:${requestId}`).slice(0, 48);
  const ref = getDatabase().ref(`mrt_idempotency/${scope}/${key}`);
  const claim = await ref.transaction((current) => {
    if (current) return;
    return {status: "processing", owner: uid, startedAt: Date.now()};
  });
  if (!claim.committed) {
    const existing = claim.snapshot.val();
    if (existing?.status === "complete") return existing.response;
    throw new HttpsError("aborted", "This request is already being processed.");
  }
  try {
    const response = await work(requestId);
    await ref.set({
      status: "complete",
      owner: uid,
      completedAt: Date.now(),
      response: response == null ? {ok: true} : response,
    });
    return response;
  } catch (error) {
    await ref.remove().catch(() => {});
    throw error;
  }
}

function clientIp(request) {
  const raw =
    request.rawRequest?.headers?.["x-forwarded-for"] ||
    request.rawRequest?.ip ||
    "unknown";
  return String(raw).split(",")[0].trim();
}

async function enforceRateLimit(scope, request, max = 10, windowMs = 60 * 60 * 1000) {
  const subject = request.auth?.uid || stableHash(clientIp(request), "mrt-rate-limit");
  const ref = getDatabase().ref(`mrt_rate_limits/${scope}/${subject}`);
  const now = Date.now();
  const result = await ref.transaction((current) => {
    const value = current || {count: 0, windowStartedAt: now};
    if (now - Number(value.windowStartedAt || 0) >= windowMs) {
      return {count: 1, windowStartedAt: now, updatedAt: now};
    }
    if (Number(value.count || 0) >= max) return;
    return {...value, count: Number(value.count || 0) + 1, updatedAt: now};
  });
  if (!result.committed) {
    throw new HttpsError("resource-exhausted", "Too many requests. Please try again later.");
  }
}

function timingSafeTextEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function secretAllowlist() {
  try {
    return new Set(
      OUTBOUND_ALLOWLIST.value()
        .split(",")
        .map(normalizeEmail)
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

/**
 * True when outbound mail may go to any address.
 *
 * The allowlist is an explicit set of addresses, which is the right safety net for dev but
 * cannot work in production: real recipients are agents and sponsors who cannot be
 * enumerated ahead of time, so every genuine send would throw. Setting
 * MRT_OUTBOUND_ALLOWLIST to "*" opts a project out of the restriction. Any other value
 * (including empty) keeps the strict allowlist, so dev stays fenced by default.
 */
function allowlistIsUnrestricted() {
  try {
    return OUTBOUND_ALLOWLIST.value().trim() === "*";
  } catch {
    return false;
  }
}

function legacyOutboundIsLive() {
  return process.env.MRT_ALLOW_LIVE_OUTBOUND === "true";
}

function transactionalEmailIsLive() {
  return !isEmulator && (
    process.env.MRT_ALLOW_LIVE_TRANSACTIONAL_EMAIL === "true" || legacyOutboundIsLive()
  );
}

function instantlyIsLive() {
  return !isEmulator && (
    process.env.MRT_ALLOW_LIVE_INSTANTLY === "true" || legacyOutboundIsLive()
  );
}

function squareSandboxIsEnabled() {
  return isEmulator || projectId() === "marketready-tours-dev";
}

async function sendTransactionalEmail({to, subject, text, html, cta = null, footerNote = "", idempotencyKey = null, from = DEFAULT_FROM}) {
  const recipient = normalizeEmail(to);
  if (!isValidEmail(recipient)) throw new Error("Invalid email recipient");
  if (!transactionalEmailIsLive()) {
    logger.info("Mock transactional email", {to: recipient, subject});
    return {ok: true, mocked: true};
  }
  if (!allowlistIsUnrestricted() && !secretAllowlist().has(recipient)) {
    throw new Error("Recipient is not on the dev outbound allowlist");
  }
  /* Every outbound message goes through the branded shell here rather than at each call site,
     so all of them stay consistent and nobody has to remember. ensureBranded is a no-op on
     anything already wrapped. `text` is sent unchanged as the plain-text alternative —
     clients that show it, and spam filters that read it, both prefer real prose. */
  const brandedHtml = ensureBranded(html, {
    preheader: text ? String(text).split("\n")[0].slice(0, 140) : "",
    cta,
    footerNote,
  });

  /* Resend is the sender as of 2026-08-12. It sends as noreply@marketreadytours.com with
     SPF+DKIM published on the domain, so mail is DMARC-aligned. The previous path — the
     legacy sendEmail function using consumer Gmail SMTP as marketreadytours@gmail.com — had
     no cryptographic relationship to the brand domain and was inconsistently spam-filtered.
     Falls back to that legacy sender only if no Resend key is configured, so a missing secret
     degrades rather than silently drops mail. */
  const resendKey = RESEND_API_KEY.value();
  if (resendKey) {
    const result = await sendViaResend({
      apiKey: resendKey,
      from,
      to: recipient,
      subject,
      text,
      html: brandedHtml,
      idempotencyKey,
    });
    return {ok: true, mocked: false, provider: "resend", id: result.id};
  }

  const url = TRANSACTIONAL_EMAIL_URL.value();
  if (!url) throw new Error("Transactional email service is not configured");
  logger.warn("Resend key missing — falling back to the legacy Gmail sender", {subject});
  const headers = {"Content-Type": "application/json"};
  const idToken = await metadataIdToken(url);
  if (idToken) headers.Authorization = `Bearer ${idToken}`;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({to: recipient, subject, message: text, html: brandedHtml}),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Transactional email failed (${response.status})`);
  return {ok: true, mocked: false, provider: "legacy"};
}

/* Mint a Google-signed OIDC identity token for `audience` from the metadata server.
   The legacy sendEmail service has NO application-level authentication — it sends as
   marketreadytours@gmail.com using a hardcoded app password, so while it is publicly
   invokable anyone on the internet can send mail as MarketReady Tours. Its source lives
   outside this repo, so the boundary is enforced at Cloud Run instead: allUsers is removed
   from its invoker binding and only this project's compute service account may call it.

   Returns null rather than throwing when no metadata server is reachable (emulator, local
   runs). While sendEmail still permits allUsers, an unauthenticated call keeps working, so
   deploying this change is safe BEFORE the invoker binding is tightened. */
async function metadataIdToken(audience) {
  if (isEmulator) return null;
  try {
    const res = await fetch(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity" +
        `?audience=${encodeURIComponent(audience)}`,
      {headers: {"Metadata-Flavor": "Google"}, signal: AbortSignal.timeout(5000)},
    );
    if (!res.ok) {
      logger.warn("Identity token request failed", {status: res.status});
      return null;
    }
    const token = (await res.text()).trim();
    return token || null;
  } catch (error) {
    logger.warn("Identity token unavailable", {error: String(error && error.message || error)});
    return null;
  }
}

/* Payment state belongs to the server, never to the caller.
   `normalizeTourForWrite` spreads the client's tour wholesale, and sponsors ride along inside
   it — so before this existed, any saveTour could assert `paid: true` and the sponsor was
   published as paid without a payment. That is how the accidental duplicate on 2026-08-13
   published two paid sponsorships: the Duplicate button copied the sponsors verbatim, including
   their paid flags AND their sponsor ids, and the server took the client's word for it.

   Payment fields are therefore carried over from the PREVIOUS server-side record, matched by
   sponsor id, and default to unpaid. A brand-new tour has no previous record, so its sponsors
   are always unpaid no matter what the client sends. Only markSponsorPaid and the Clover
   webhook — which write mrt_tours_private directly — can move a sponsor into the paid state. */
const SPONSOR_PAYMENT_FIELDS = ["paid", "paymentStatus", "paymentMethod", "paidAt", "paymentRef"];

function sanitizeSponsorPayments(rawSponsors, previousSponsors) {
  // RTDB removes empty arrays, so a reloaded tour with no sponsors omits this field.
  // Never introduce undefined into the transaction when saving its first listing.
  if (rawSponsors == null) return [];
  if (!Array.isArray(rawSponsors)) return rawSponsors;
  const priorById = new Map();
  for (const prior of Array.isArray(previousSponsors) ? previousSponsors : []) {
    if (prior && prior.id) priorById.set(String(prior.id), prior);
  }
  return rawSponsors.map((sponsor) => {
    if (!sponsor || typeof sponsor !== "object") return sponsor;
    const next = {...sponsor};
    for (const field of SPONSOR_PAYMENT_FIELDS) delete next[field];
    const prior = priorById.get(String(sponsor.id));
    if (prior) {
      for (const field of SPONSOR_PAYMENT_FIELDS) {
        if (prior[field] !== undefined) next[field] = prior[field];
      }
    }
    if (next.paid !== true) {
      next.paid = false;
      next.paymentStatus = prior && prior.paymentStatus ? prior.paymentStatus : "unpaid";
    }
    return next;
  });
}

function normalizeTourForWrite(raw, uid, previous = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpsError("invalid-argument", "tour must be an object.");
  }
  if (previous?.cancelled) throw new HttpsError("failed-precondition", "This tour has been cancelled. Its payment records are retained for refund follow-up.");
  const id = cleanText(raw.id, 128, "tour id", true);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new HttpsError("invalid-argument", "tour id contains unsupported characters.");
  }
  const listings = Array.isArray(raw.listings) ? raw.listings : [];
  const listingIds = new Set();
  for (const listing of listings) {
    const listingId = cleanText(listing?.id, 128, "listing id", true);
    if (listingIds.has(listingId)) {
      throw new HttpsError("invalid-argument", "listing ids must be unique.");
    }
    listingIds.add(listingId);
    if (listing.agentEmail && !isValidEmail(listing.agentEmail)) {
      throw new HttpsError("invalid-argument", `Invalid agent email for ${listingId}.`);
    }
  }
  const now = Date.now();
  const next = {
    ...raw,
    id,
    listings,
    createdAt: Number(previous?.createdAt) || now,
    createdBy: previous?.createdBy || uid,
    updatedAt: now,
    updatedBy: uid,
    version: Number(previous?.version || 0) + 1,
  };
  delete next.cancelled;
  delete next.cancellation;
  delete next.ratings;
  delete next.ratingSubmissions;
  delete next.favorites;
  // Sponsors carry money state, so they are re-derived from the server record, not the client.
  next.sponsors = sanitizeSponsorPayments(raw.sponsors, previous?.sponsors);
  if (sponsorRemovalBlocked(previous?.sponsors, next.sponsors)) {
    throw new HttpsError("failed-precondition", "A paid sponsor cannot be removed. Contact the sponsor and resolve their payment first. Mark Unpaid only records a payment correction; it does not issue a refund.");
  }
  // Validate the materialized view before the private transaction commits so a malformed
  // public asset cannot leave private/public tour records at different versions.
  publicTourProjection(next);
  return next;
}

exports.verifyTourCode = onCall(callableOptions, async (request) => {
  assertSafeProject();
  const uid = assertAuthenticated(request);
  await enforceRateLimit("verifyTourCode", request, 20, 60 * 60 * 1000);
  const tourId = cleanText(request.data?.tourId, 128, "tourId", true);
  const code = cleanText(request.data?.code, 32, "code", true);
  const tour = (await getDatabase().ref(`mrt_tours_private/${tourId}`).get()).val();
  if (!tour || tour.cancelled || !timingSafeTextEqual(tour.code, code)) {
    throw new HttpsError("permission-denied", "The tour code is incorrect.");
  }
  const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  const grantId = crypto.randomUUID();
  await getDatabase().ref(`mrt_rating_grants/${uid}/${tourId}`).set({
    grantId,
    expiresAt,
    createdAt: Date.now(),
  });
  return {grantId, expiresAt};
});

exports.submitRating = onCall(
  {
    ...callableOptions,
  },
  async (request) => {
  assertSafeProject();
  const uid = assertAuthenticated(request);
  await enforceRateLimit("submitRating", request, 60, 24 * 60 * 60 * 1000);
  return idempotent("submitRating", uid, request.data?.requestId, async () => {
    const tourId = cleanText(request.data?.tourId, 128, "tourId", true);
    const listingId = cleanText(request.data?.listingId, 128, "listingId", true);
    const grantId = cleanText(request.data?.grantId, 128, "grantId", true);
    const [grantSnapshot, tourSnapshot] = await Promise.all([
      getDatabase().ref(`mrt_rating_grants/${uid}/${tourId}`).get(),
      getDatabase().ref(`mrt_tours_private/${tourId}`).get(),
    ]);
    const grant = grantSnapshot.val();
    const tour = tourSnapshot.val();
    if (
      !grant ||
      grant.grantId !== grantId ||
      Number(grant.expiresAt || 0) <= Date.now()
    ) {
      throw new HttpsError("permission-denied", "Tour access has expired. Enter the code again.");
    }
    if (tour?.cancelled || !tour?.listings?.some((listing) => listing?.id === listingId)) {
      throw new HttpsError("not-found", "The selected listing does not exist.");
    }
    let rating;
    try {
      rating = validateRating(request.data?.rating);
    } catch (error) {
      throw new HttpsError("invalid-argument", error.message);
    }
    const tempPhotoIds = Array.isArray(request.data?.tempPhotoIds)
      ? request.data.tempPhotoIds
          .map((value) => cleanText(value, 128, "photo id"))
          .filter((value) => /^[a-zA-Z0-9_-]+$/.test(value))
          .slice(0, 5)
      : [];
    const submittedAt = Date.now();
    const photoPaths = [];
    if (tempPhotoIds.length) {
      const bucket = getStorage().bucket();
      for (const photoId of tempPhotoIds) {
        const sourcePath = `mrt_upload_temp/${uid}/${photoId}`;
        const destinationPath = `mrt_rating_photos/${tourId}/${listingId}/${uid}/${photoId}`;
        const [exists] = await bucket.file(sourcePath).exists();
        if (!exists) throw new HttpsError("failed-precondition", "An uploaded photo is missing.");
        await bucket.file(sourcePath).copy(bucket.file(destinationPath));
        await bucket.file(sourcePath).delete().catch(() => {});
        photoPaths.push(destinationPath);
      }
    }
    const privateRef = getDatabase().ref(
      `mrt_ratings_private/${tourId}/${listingId}/${uid}`,
    );
    await privateRef.set({...rating, photoPaths, submittedAt, updatedAt: submittedAt});
    const listingRatings = (
      await getDatabase().ref(`mrt_ratings_private/${tourId}/${listingId}`).get()
    ).val();
    const aggregate = ratingAggregate(listingRatings);
    await getDatabase().ref(`mrt_ratings_public/${tourId}/${listingId}`).set({
      ...aggregate,
      updatedAt: submittedAt,
    });
    const listing = tour.listings.find((entry) => entry?.id === listingId);
    let notificationStatus = "not_requested";
    if (isValidEmail(listing?.agentEmail)) {
      try {
        const rendered = buildEvaluationEmail({tour: {...tour, id: tourId}, listing,
          ratings: [{...rating, photoPaths, submittedAt}], single: true});
        const id = stableHash(`${uid}/${tourId}/${listingId}/${request.data?.requestId || submittedAt}`);
        const ref = getDatabase().ref(`mrt_email_outbox/${id}`);
        const message = {to: listing.agentEmail, from: DEFAULT_FROM, ...rendered,
          html: ensureBranded(rendered.html, {preheader: rendered.text?.split("\n")[0] || ""})};
        const planned = emailJob(id, message);
        await ref.transaction(current => current || planned);
        const delivery = await deliverEmailJob(ref, sendEvaluationJob);
        notificationStatus = delivery.status === "sent" ? "sent" : "queued";
        if (delivery.status === "dead") notificationStatus = "failed";
      } catch (error) {
        notificationStatus = "failed";
        logger.error("Rating notification failed", {tourId, listingId, error});
      }
    }
    return {ok: true, updatedAt: submittedAt, aggregate, notificationStatus};
  });
  },
);

exports.submitIntake = onCall(
  {
    ...callableOptions,
  },
  async (request) => {
  assertSafeProject();
  const uid = assertAuthenticated(request);
  if (request.data?.type === "diagnostic") {
    await enforceRateLimit("clientDiagnostic", request, 10, 60 * 60 * 1000);
    const raw = request.data.payload || {};
    const eventId = String(raw.eventId || "");
    const operation = String(raw.operation || "");
    const code = String(raw.code || "");
    const release = String(raw.release || "unknown");
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(eventId) || !/^[a-zA-Z]{1,60}$/.test(operation) ||
        !["network", "internal", "unavailable", "deadline-exceeded", "request-failed"].includes(code) ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(release)) {
      throw new HttpsError("invalid-argument", "Invalid diagnostic event.");
    }
    const ref = getDatabase().ref(`mrt_client_events/${uid}/${eventId}`);
    const transaction = await ref.transaction(current => current || {operation, code, release, receivedAt: Date.now()});
    logger.error("Client operation failed", {eventId, operation, code, release});
    return {ok: transaction.committed, id: eventId};
  }
  await enforceRateLimit("submitIntake", request, 20, 24 * 60 * 60 * 1000);
  return idempotent("submitIntake", uid, request.data?.requestId, async () => {
    const type = cleanText(request.data?.type, 40, "type", true);
    if (!["listing", "tour", "sponsor", "contact"].includes(type)) {
      throw new HttpsError("invalid-argument", "Unsupported intake type.");
    }
    const payload = request.data?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new HttpsError("invalid-argument", "payload must be an object.");
    }
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > 100000) {
      throw new HttpsError("invalid-argument", "The submitted form is too large.");
    }
    if (payload.website) {
      // Honeypot submissions receive a neutral response without storing or notifying.
      return {ok: true, accepted: true};
    }
    const email = normalizeEmail(payload.email || payload.agentEmail);
    if (!isValidEmail(email)) {
      throw new HttpsError("invalid-argument", "A valid email is required.");
    }
    const name = cleanText(payload.name || payload.agentName, 160, "name", true);
    const id = crypto.randomUUID();
    const record = {
      ...payload,
      id,
      name,
      email,
      status: "pending",
      submittedAt: Date.now(),
      submittedBy: uid,
    };
    if (type === "sponsor") {
      const plan = sponsorPlanDetails(payload.paymentPlan || payload.plan);
      const tourId = cleanText(payload.tourId, 128, "tourId", true);
      const tour = (await getDatabase().ref(`mrt_tours_private/${tourId}`).get()).val();
      if (!tour || tour.cancelled || tour.archived === true || tour.date < localYmd()) {
        throw new HttpsError("failed-precondition", "That tour is no longer open.");
      }
      record.tourId = tourId;
      record.tourName = tour.name;
      record.paymentPlan = plan.key;
      delete record.plan;
      record.paid = false;
      record.paymentStatus = "pending";
    }
    delete record.website;
    const tempPhotoIds = Array.isArray(payload.tempPhotoIds)
      ? payload.tempPhotoIds
          .map((value) => cleanText(value, 128, "photo id"))
          .filter((value) => /^[a-zA-Z0-9_-]+$/.test(value))
          .slice(0, 3)
      : [];
    delete record.tempPhotoIds;
    delete record.photos;
    if (type === "listing" && tempPhotoIds.length) {
      const bucket = getStorage().bucket();
      const photoUrls = [];
      for (const photoId of tempPhotoIds) {
        const sourcePath = `mrt_upload_temp/${uid}/${photoId}`;
        const destinationPath = `mrt_listing_photos/${id}/${photoId}`;
        const [exists] = await bucket.file(sourcePath).exists();
        if (!exists) throw new HttpsError("failed-precondition", "An uploaded photo is missing.");
        const downloadToken = crypto.randomUUID();
        await bucket.file(sourcePath).copy(bucket.file(destinationPath), {
          metadata: {metadata: {firebaseStorageDownloadTokens: downloadToken}},
        });
        await bucket.file(sourcePath).delete().catch(() => {});
        photoUrls.push(
          `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket.name)}` +
          `/o/${encodeURIComponent(destinationPath)}?alt=media&token=${downloadToken}`,
        );
      }
      record.photos = photoUrls;
    }
    const pathByType = {
      listing: "mrt_listing_requests",
      tour: "mrt_tour_requests",
      sponsor: "mrt_sponsor_signups",
      contact: "mrt_contact_requests",
    };
    await getDatabase().ref(`${pathByType[type]}/${id}`).set(record);
    let notificationStatus = "mocked";
    try {
      await sendTransactionalEmail({
        to: email,
        subject: "We received your MarketReady Tours request",
        text: `Hi ${name},\n\nYour ${type} request has been received. We will follow up shortly.`,
        html: `<p>Hi ${escapeHtml(name)},</p><p>Your ${escapeHtml(type)} request has been received. We will follow up shortly.</p>`,
      });
      notificationStatus = transactionalEmailIsLive() ? "sent" : "mocked";
    } catch (error) {
      notificationStatus = "failed";
      logger.error("Intake confirmation failed", {type, id, error});
    }
    return {ok: true, accepted: true, id, notificationStatus};
  });
  },
);

/* Reads only the reminder rows a tour could own. The ids are derived, not queried, so this
   stays a fixed handful of point reads (two per listing, plus any listing the edit removed)
   rather than a scan of a table that grows with every tour ever run. */
async function loadRemindersByIds(ids) {
  const entries = await Promise.all(
    [...ids].map(async (id) => [id, (await getDatabase().ref(`mrt_reminders/${id}`).get()).val()]),
  );
  return Object.fromEntries(entries.filter(([, value]) => value));
}

// Cancellation, payment receipts and their notification jobs commit together. Root transactions
// are limited to multi-location admin/payment operations, not ratings or read requests.
async function atomicState(change) {
  const ref = getDatabase().ref();
  const fresh = (await ref.get()).val() || {};
  let first = true, failure = null;
  const result = await ref.transaction(current => {
    const state = current === null && first ? fresh : current;
    first = false; failure = null;
    if (!state) return;
    try { return change(state); } catch (error) { failure = error; return; }
  });
  if (failure) throw failure;
  if (!result.committed) throw new HttpsError("aborted", "Data changed. Reload and try again.");
  return result;
}
function setStatePath(state, path, value) {
  const parts = path.split('/'); let node = state;
  for (const key of parts.slice(0, -1)) node = node[key] ||= {};
  if (value === null) delete node[parts.at(-1)]; else node[parts.at(-1)] = value;
}
async function commitActiveUpdates(updates) {
  return atomicState(state => {
    for (const [path, value] of Object.entries(updates)) {
      const [root, id] = path.split('/');
      const tour = state.mrt_tours_private?.[id];
      if (root === 'mrt_tours_private' && tour?.cancelled) throw new HttpsError("failed-precondition", "This tour has been cancelled.");
      if (root === 'mrt_tours_private' && value?.version && tour && value.version !== Number(tour.version || 0) + 1) throw new HttpsError("aborted", "The tour changed. Reload and try again.");
      if (root === 'mrt_tours_public' && tour?.cancelled) { setStatePath(state, path, null); continue; }
      if (root === 'mrt_reminders' && state.mrt_tours_private?.[state.mrt_reminders?.[id]?.tourId || value?.tourId]?.cancelled) continue;
      setStatePath(state, path, value);
    }
    return state;
  });
}
async function publishTourProjection(tour) {
  return atomicState(state => {
    const latest = state.mrt_tours_private?.[tour.id];
    if (!latest) return state;
    setStatePath(state, `mrt_tours_public/${tour.id}`, publicTourProjection(latest));
    return state;
  });
}

async function checkPublicTours() {
  const tours = (await getDatabase().ref("mrt_tours_private").get()).val() || {};
  const publicTours = (await getDatabase().ref("mrt_tours_public").get()).val() || {};
  let repaired = 0;
  for (const tour of Object.values(tours)) {
    try {
      const current = publicTours[tour.id];
      const projected = publicTourProjection(tour);
      const canonical = value => JSON.stringify(value, function(key, item) {
        if (Array.isArray(item) && !item.length) return undefined;
        return item && !Array.isArray(item) && typeof item === "object"
          ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item;
      });
      if (canonical(current || null) !== canonical(projected) && Date.now() - Number(tour.updatedAt || 0) > 30000) {
        repaired++;
        logger.error("Public tour projection differs from saved tour", {tourId: tour.id,
          privateVersion: tour.version, publicVersion: current?.version || null});
      }
    } catch (error) { logger.error("Public tour reconciliation failed", {tourId: tour.id, error: error.message}); }
  }
  const ratings = (await getDatabase().ref("mrt_ratings_private").get()).val() || {};
  const aggregates = (await getDatabase().ref("mrt_ratings_public").get()).val() || {};
  for (const [tourId, listings] of Object.entries(ratings)) {
    for (const [listingId, submissions] of Object.entries(listings)) {
      const expected = ratingAggregate(submissions), current = aggregates[tourId]?.[listingId];
      if (!current || (Date.now() - Number(current.updatedAt || 0) > 30000 &&
          (expected.count !== current.count || RATING_KEYS.some(key => expected.averages[key] !== current.averages?.[key])))) {
        logger.error("Rating aggregate differs from saved evaluations", {tourId, listingId});
      }
    }
  }
  const reminders = (await getDatabase().ref("mrt_reminders").get()).val() || {};
  for (const tour of Object.values(tours)) {
    if (Date.now() - Number(tour.updatedAt || 0) < 30000) continue;
    for (const id of planTourReminders({tour, now: Date.now()}).keys()) {
      if (!reminders[id]) logger.error("Expected tour reminder missing", {tourId: tour.id, reminderId: id});
    }
  }
  const overdue = Object.values(reminders).filter(row => ["pending", "failed"].includes(row.status) && Number(row.nextAttemptAt) < Date.now() - 15 * 60000).length;
  if (overdue) logger.error("Tour reminders overdue", {count: overdue});
  logger.info("Public tour consistency check completed", {checked: Object.keys(tours).length, mismatches: repaired});
}

async function sendEvaluationJob(message) {
  if (transactionalEmailIsLive() && !RESEND_API_KEY.value()) throw new Error("Evaluation delivery requires the configured Resend sender");
  return sendTransactionalEmail(message);
}

async function processEvaluationOutbox() {
  const jobs = (await getDatabase().ref("mrt_email_outbox").orderByChild("nextAttemptAt").endAt(Date.now()).limitToFirst(10).get()).val() || {};
  const counts = {};
  const deadline = Date.now() + 20000;
  for (const id of Object.keys(jobs)) {
    if (Date.now() > deadline) break;
    const result = await deliverEmailJob(getDatabase().ref(`mrt_email_outbox/${id}`), sendEvaluationJob);
    counts[result.status] = (counts[result.status] || 0) + 1;
    if (["failed", "dead"].includes(result.status)) logger.error("Evaluation email delivery needs attention", {jobId: id, status: result.status});
  }
  logger.info("Evaluation outbox completed", {scanned: Object.keys(jobs).length, ...counts});
}

// Saving tours only writes data and reconciles future reminder jobs. It must not
// depend on the email provider's secret being available at container startup.
// Use the atomic-writer memory/concurrency profile; retain the existing 20-instance limit.
exports.saveTour = onCall({...callableOptions, ...atomicWriteOptions, maxInstances: 20, secrets: []}, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request);
  return idempotent("saveTour", uid, request.data?.requestId, async () => {
    const raw = request.data?.tour;
    const tourId = cleanText(raw?.id, 128, "tour id", true);
    const expectedVersion = Number(request.data?.expectedVersion || 0);
    const ref = getDatabase().ref(`mrt_tours_private/${tourId}`);
    let next;
    let previousTour = null;
    let validationError = null;
    const transaction = await ref.transaction((current) => {
      validationError = null;
      if (current && Number(current.version || 0) !== expectedVersion) return;
      /* The handler can run more than once; the committed run is the last, so this ends up
         holding the revision we actually replaced. That is what tells us which listings were
         removed by this edit, and therefore whose reminders to cancel. */
      previousTour = current || null;
      // Firebase can invoke this callback outside the surrounding promise stack.
      // Abort invalid writes, then surface the actionable callable error afterwards.
      try { next = normalizeTourForWrite(raw, uid, current); }
      catch (error) { validationError = error; return; }
      return next;
    });
    if (validationError) throw validationError;
    if (!transaction.committed) {
      throw new HttpsError("aborted", "This tour changed elsewhere. Reload and try again.");
    }
    try {
      await publishTourProjection(next);
    } catch (error) {
      logger.error("Failed to materialize public tour projection", {tourId, error});
      throw new HttpsError("internal", "The tour saved but its public view could not be updated.");
    }
    /* Reminders are derived from the tour, so every save reconciles them: new listings get a
       48h and a 24h reminder, removed ones have theirs cancelled, and a moved date reschedules
       what has not gone out yet. Before this, jobs were only ever created by
       approveListingRequest, so a tour built by hand in the editor — which is how they are
       actually built — silently had none.

       This deliberately cannot fail the save. The tour is already committed by this point and
       there is nothing to roll back to; throwing here would report failure for a save that
       succeeded and invite the user to save again. It logs at error instead, which is visible
       precisely because the worker now logs its scans too. */
    let reminders = null;
    try {
      const ids = candidateReminderIds({tour: next, previous: previousTour});
      const existing = await loadRemindersByIds(ids);
      const result = reconcileTourReminders({
        tour: next,
        previous: previousTour,
        existing,
        now: Date.now(),
        actorUid: uid,
      });
      if (Object.keys(result.updates).length > 0) {
        await commitActiveUpdates(result.updates);
      }
      reminders = result.stats;
      logger.info("Reminders reconciled", {tourId, ...result.stats});
    } catch (error) {
      logger.error("Reminder reconciliation failed", {tourId, error: error?.message});
    }
    return {ok: true, tour: next, version: next.version, reminders};
  });
});

/* Issue the automatic Stripe refunds owed on a cancelled tour, then record each result.

   Runs AFTER the cancellation has committed, never inside it: a refund is an external,
   irreversible call and must not be repeated by a transaction retry. The Stripe
   idempotency key is derived from the checkout session, so calling this again for the same
   tour (a retried cancel, a redelivered webhook) returns the original refund instead of
   issuing a second one. A refund that fails leaves its task pending with the reason, so it
   falls back to the manual path instead of being lost. */
async function issueAutomaticRefunds(tourId) {
  const tour = (await getDatabase().ref(`mrt_tours_private/${tourId}`).get()).val();
  if (!tour?.cancelled) return;
  const due = Object.values(tour.cancellation?.refundTasks || {})
    .filter(task => task.autoRefund === true && task.status === 'pending' && !task.refundId);
  for (const task of due) {
    let refund = null; let failure = '';
    try {
      refund = isEmulator
        ? emulatedStripeRefund(task)
        : await createStripeRefund({
          apiKey: STRIPE_API_KEY.value(), paymentIntentId: task.paymentId,
          idempotencyKey: `mrt-tour-cancel-refund/${task.checkoutSessionId}`,
          metadata: {tourId, sponsorId: task.sponsorId, reason: 'tour_cancelled'},
        });
    } catch (error) {
      failure = String(error.message || error).slice(0, 300);
      logger.error("Automatic Stripe refund failed; left for manual resolution", {tourId, taskId: task.id, error: failure});
    }
    await atomicState(state => {
      const stored = state.mrt_tours_private?.[tourId]?.cancellation?.refundTasks?.[task.id];
      if (!stored || stored.status !== 'pending') return state;
      const now = Date.now();
      if (!refund) { Object.assign(stored, {autoRefundError: failure, autoRefundFailedAt: now}); return state; }
      const amount = Number.isFinite(refund.amountCents) ? ` of $${(refund.amountCents / 100).toFixed(2)}` : '';
      /* null clears the fields: the database drops null values. */
      Object.assign(stored, {status:'resolved', refundId:refund.refundId, refundStatus:refund.status, resolvedAt:now, resolvedBy:'stripe-automatic',
        resolutionNote:`Refunded automatically through Stripe${amount} (${refund.refundId}).`, autoRefundError:null, autoRefundFailedAt:null});
      const payment = state.mrt_sponsor_payments?.[task.checkoutSessionId];
      if (payment) Object.assign(payment, {stripeRefundId:refund.refundId, refundStatus:refund.status, refundedAt:now,
        ...(Number.isFinite(refund.amountCents) ? {refundedCents:refund.amountCents} : {})});
      const tourState = state.mrt_tours_private[tourId];
      tourState.version = Number(tourState.version || 0) + 1; tourState.updatedAt = now;
      return state;
    });
  }
}

/* The emulator never reaches Stripe. A PaymentIntent id containing "RefundFails" stands in
   for a refund Stripe rejects, so the fallback to manual resolution is exercised. */
function emulatedStripeRefund(task) {
  if (String(task.paymentId).includes('RefundFails')) throw new Error('Stripe refund failed (402): emulated failure');
  return {refundId: `re_emulated_${task.paymentId}`, status: 'succeeded', amountCents: task.amountCents};
}

exports.deleteTour = onCall({...callableOptions, ...atomicWriteOptions, secrets: [...callableOptions.secrets, STRIPE_API_KEY]}, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request);
  const tourId = cleanText(request.data?.tourId, 128, "tourId", true);
  if (!/^[a-zA-Z0-9_-]+$/.test(tourId)) throw new HttpsError("invalid-argument", "Invalid tour identifier.");
  const action = request.data?.action || 'cancel';
  if (action === 'preview') {
    const [tour, payments, invoices] = await Promise.all([
      getDatabase().ref(`mrt_tours_private/${tourId}`).get(), getDatabase().ref('mrt_sponsor_payments').get(), getDatabase().ref('mrt_invoices').get()
    ]);
    if (!tour.exists()) throw new HttpsError("not-found", "Tour was not found.");
    const preview = cancellationPreview(tour.val(), payments.val() || {}, invoices.val() || {});
    if (preview.cancelled) {
      const job = (await getDatabase().ref(`mrt_email_outbox/cancellation_${tourId}`).get()).val();
      preview.notificationStatus = job?.status === 'sent' ? 'accepted by email provider' : job?.status === 'dead' ? 'failed; contact support' : job?.status === 'failed' ? 'queued for retry' : job ? 'queued' : 'not queued';
    }
    return preview;
  }
  /* Try again the automatic refunds that failed on an already-cancelled tour, for example
     after the Stripe key was given refund permission. Safe to repeat: the refund carries the
     same idempotency key as the first attempt, and a task that is already resolved is skipped. */
  if (action === 'retryRefunds') {
    await enforceRateLimit("retryRefunds", request, 30, 60 * 60 * 1000);
    await issueAutomaticRefunds(tourId);
    return {ok: true};
  }
  if (!['cancel', 'resolve'].includes(action)) throw new HttpsError("invalid-argument", "Unknown cancellation action.");
  // Resolve the recipient from Firebase Auth, never a client-provided address.
  const actor = await getAuth().getUser(uid);
  const email = normalizeEmail(actor.email);
  if (!isValidEmail(email)) throw new HttpsError("failed-precondition", "Your account needs an email address before cancelling a tour.");
  return idempotent('deleteTour', uid, request.data?.requestId, async () => {
    let saved;
    await atomicState(state => {
      const tour = state.mrt_tours_private?.[tourId];
      if (!tour) throw new HttpsError("not-found", "Tour was not found.");
      if (action === 'resolve') {
        const tasks = tour.cancellation?.refundTasks || {};
        const task = Object.hasOwn(tasks, request.data.taskId) ? tasks[request.data.taskId] : null;
        if (!tour.cancelled || !task) throw new HttpsError("not-found", "Refund task was not found.");
        const note = typeof request.data.resolutionNote === 'string' ? request.data.resolutionNote.trim() : '';
        if (note.length < 5 || note.length > 2000) throw new HttpsError("invalid-argument", "Enter a refund reference or resolution note (5–2000 characters).");
        if (task.status !== 'resolved') Object.assign(task, {status:'resolved', resolutionNote:note, resolvedAt:Date.now(), resolvedBy:uid});
        saved = tour;
        return state;
      }
      if (tour.cancelled) { saved = tour; return state; }
      if (Number(tour.version || 0) !== Number(request.data.expectedVersion || 0)) throw new HttpsError("aborted", "This tour changed. Review its current payments and try again.");
      const preview = cancellationPreview(tour, state.mrt_sponsor_payments || {}, state.mrt_invoices || {});
      if (preview.tasks.length && (request.data.acknowledgeRefunds !== true || request.data.previewKey !== preview.previewKey)) throw new HttpsError("failed-precondition", "Review the paid sponsors and acknowledge that their payments still need to be resolved.");
      const now = Date.now();
      const tasks = Object.fromEntries(preview.tasks.map(task => [task.id, task]));
      saved = {...tour, cancelled:true, version:Number(tour.version || 0)+1, updatedAt:now,
        cancellation:{cancelledAt:now, cancelledBy:uid, notificationEmail:email, refundTasks:tasks}};
      state.mrt_tours_private[tourId] = saved;
      setStatePath(state, `mrt_tours_public/${tourId}`, null);
      for (const row of Object.values(state.mrt_reminders || {})) {
        if (row.tourId === tourId && ['pending','failed','processing'].includes(row.status)) Object.assign(row, {status:'cancelled', cancelledBy:uid, updatedAt:now, nextAttemptAt:TERMINAL_NEXT_ATTEMPT_AT});
      }
      const jobId = 'cancellation_' + tourId;
      setStatePath(state, `mrt_email_outbox/${jobId}`, emailJob(jobId, cancellationMessage(saved, tasks, email), now));
      return state;
    });
    if (action === 'cancel') await issueAutomaticRefunds(tourId);
    return {ok:true, cancelled:true, deleted:true, tour:(await getDatabase().ref(`mrt_tours_private/${tourId}`).get()).val()};
  });
});

exports.createAdmin = onCall(
  callableOptions,
  async (request) => {
    assertSafeProject();
    const {uid} = assertAdmin(request, true);
    return idempotent("createAdmin", uid, request.data?.requestId, async () => {
      const email = normalizeEmail(request.data?.email);
      const name = cleanText(request.data?.name, 160, "name", true);
      const role = request.data?.role === "super" ? "super" : "admin";
      if (!isValidEmail(email)) throw new HttpsError("invalid-argument", "Email is invalid.");
      let user;
      try {
        user = await getAuth().getUserByEmail(email);
        user = await getAuth().updateUser(user.uid, {disabled: false, displayName: name});
      } catch (error) {
        if (error.code !== "auth/user-not-found") throw error;
        // Give the account a password provider from the start. An unguessable random value
        // is used; nobody ever learns it — it is never returned, never logged, and is
        // superseded when the invitee sets their own via the link below.
        //
        // NOTE: this was originally committed as the fix for invitations failing with
        // "expired or has already been used". THAT DIAGNOSIS WAS WRONG. The real cause was
        // an API-key referrer restriction: Firebase's reset page is served from
        // marketready-tours.firebaseapp.com, which was missing from the browser key's
        // allowed-referrer list, so the page's own verification call returned 403 and the
        // UI reported it as an expired code. Fixed 2026-08-11 by adding that domain (and
        // marketready-tours.web.app) to the key. Keeping this because a passwordless admin
        // account is still an odd state, not because it fixes anything.
        user = await getAuth().createUser({
          email,
          displayName: name,
          emailVerified: false,
          password: crypto.randomBytes(32).toString("base64url"),
        });
      }
      await getAuth().setCustomUserClaims(user.uid, {mrtRole: role});
      await getAuth().revokeRefreshTokens(user.uid);
      await getDatabase().ref(`admins/${user.uid}`).set({
        uid: user.uid,
        email,
        name,
        role,
        active: true,
        updatedAt: Date.now(),
        updatedBy: uid,
      });
      /* This is now the ONLY sender for account setup. The client no longer calls
         sendPasswordResetEmail afterwards — two senders meant two oobCodes, and Firebase
         invalidates the earlier one, so invitees got two emails of which one was always dead
         (observed 2026-08-11).

         Delivery moved here because Firebase has LOCKED template editing on this project
         ("Email template updates are currently unavailable for this project"), so its emails
         cannot be branded. Sending our own means we control the design, and it now goes via
         Resend as noreply@marketreadytours.com — domain-authenticated, with delivery logs
         Firebase never gave us. */
      const setupLink = await getAuth().generatePasswordResetLink(email);
      await sendTransactionalEmail({
        to: email,
        subject: "Set up your MarketReady Tours account",
        text: `Hi ${name},\n\nAn admin account has been created for you on MarketReady Tours.\n\n` +
          `Choose your password here:\n${setupLink}\n\nThen sign in at https://marketreadytours.com/#/login`,
        html: `<p style="margin:0 0 14px;">Hi ${escapeHtml(name)},</p>` +
          `<p style="margin:0 0 14px;">An admin account has been created for you on ` +
          `<strong>MarketReady Tours</strong>.</p>` +
          `<p style="margin:0 0 4px;">Choose your password using the button below, then ` +
          `<a href="https://marketreadytours.com/#/login">sign in to MarketReady Tours</a>.</p>`,
        cta: {label: "Choose your password", url: setupLink},
        footerNote: "This link can only be used once and expires after a short time.",
      });
      return {ok: true, admin: {uid: user.uid, email, name, role, active: true}};
    });
  },
);

exports.updateAdmin = onCall(callableOptions, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request, true);
  return idempotent("updateAdmin", uid, request.data?.requestId, async () => {
    const targetUid = cleanText(request.data?.uid, 128, "uid", true);
    const snapshot = await getDatabase().ref(`admins/${targetUid}`).get();
    const existing = snapshot.val();
    if (!existing) throw new HttpsError("not-found", "Admin was not found.");
    const name = cleanText(request.data?.name || existing.name, 160, "name", true);
    const role = request.data?.role === "super" ? "super" : "admin";
    await getAuth().updateUser(targetUid, {displayName: name});
    await getAuth().setCustomUserClaims(targetUid, {mrtRole: role});
    await getAuth().revokeRefreshTokens(targetUid);
    const next = {...existing, name, role, active: true, updatedAt: Date.now(), updatedBy: uid};
    await getDatabase().ref(`admins/${targetUid}`).set(next);
    return {ok: true, admin: next};
  });
});

exports.disableAdmin = onCall(callableOptions, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request, true);
  return idempotent("disableAdmin", uid, request.data?.requestId, async () => {
    const targetUid = cleanText(request.data?.uid, 128, "uid", true);
    if (targetUid === uid) {
      throw new HttpsError("failed-precondition", "You cannot disable your own account.");
    }
    await getAuth().updateUser(targetUid, {disabled: true});
    await getAuth().setCustomUserClaims(targetUid, {});
    await getAuth().revokeRefreshTokens(targetUid);
    await getDatabase().ref(`admins/${targetUid}`).update({
      active: false,
      disabledAt: Date.now(),
      updatedAt: Date.now(),
      updatedBy: uid,
    });
    return {ok: true};
  });
});

exports.sendAdminPasswordReset = onCall(
  callableOptions,
  async (request) => {
    assertSafeProject();
    const {uid} = assertAdmin(request, true);
    return idempotent("sendAdminPasswordReset", uid, request.data?.requestId, async () => {
      const targetUid = cleanText(request.data?.uid, 128, "uid", true);
      const admin = (await getDatabase().ref(`admins/${targetUid}`).get()).val();
      if (!admin?.active || !isValidEmail(admin.email)) {
        throw new HttpsError("not-found", "Active admin account was not found.");
      }
      const resetLink = await getAuth().generatePasswordResetLink(admin.email);
      /* An admin triggered this on someone else's behalf, so the copy says so — otherwise it
         reads as an unrequested reset and looks like an account compromise. */
      /* Truncate rather than cleanText() — this name is stored data, not request input, and
         cleanText THROWS past its limit, which would kill the reset instead of sending it. */
      const name = String(admin.name || "").trim().slice(0, 80);
      await sendTransactionalEmail({
        to: admin.email,
        subject: "Reset your MarketReady Tours password",
        text:
          `${name ? `Hi ${name},` : "Hello,"}\n\n` +
          "A MarketReady Tours administrator started a password reset for your account. " +
          `Choose a new password here:\n\n${resetLink}\n\n` +
          "If you weren't expecting this, contact your administrator before using the link.",
        html:
          `<p style="margin:0 0 14px;">${name ? `Hi ${escapeHtml(name)},` : "Hello,"}</p>` +
          `<p style="margin:0 0 14px;">A MarketReady Tours administrator started a password ` +
          `reset for <strong>${escapeHtml(admin.email)}</strong>.</p>` +
          `<p style="margin:0 0 4px;">Use the button below to choose a new password.</p>`,
        cta: {label: "Set a new password", url: resetLink},
        footerNote:
          "If you weren't expecting this, contact your administrator before using the link. " +
          "It can only be used once and expires after a short time.",
      });
      return {ok: true};
    });
  },
);

exports.requestAdminPasswordReset = onCall(
  callableOptions,
  async (request) => {
    assertSafeProject();
    assertAuthenticated(request);
    await enforceRateLimit("requestAdminPasswordReset", request, 5, 60 * 60 * 1000);
    const email = normalizeEmail(request.data?.email);
    if (!isValidEmail(email)) {
      throw new HttpsError("invalid-argument", "Enter a valid email address.");
    }
    try {
      const user = await getAuth().getUserByEmail(email);
      const admin = (await getDatabase().ref(`admins/${user.uid}`).get()).val();
      if (admin?.active && ["super", "admin"].includes(admin.role)) {
        const resetLink = await getAuth().generatePasswordResetLink(email);
        await sendTransactionalEmail({
          to: email,
          subject: "Reset your MarketReady Tours password",
          text: `Hello,\n\nWe received a request to reset the password for ${email}.\n\n` +
            `Choose a new password here:\n${resetLink}\n\n` +
            `If you didn't ask for this, you can ignore this email — your password won't change.`,
          html: `<p style="margin:0 0 14px;">Hello,</p>` +
            `<p style="margin:0 0 14px;">We received a request to reset the password for ` +
            `<strong>${escapeHtml(email)}</strong>.</p>` +
            `<p style="margin:0 0 4px;">Choose a new password using the button below. If you didn't ` +
            `ask for this, you can ignore this email — your password won't change.</p>`,
          cta: {label: "Set a new password", url: resetLink},
          footerNote: "This link can only be used once and expires after a short time.",
        });
      }
    } catch (error) {
      // Always return the same response to avoid disclosing whether an admin account exists.
      logger.info("Password reset request completed without delivery", {email, code: error?.code});
    }
    return {ok: true};
  },
);

exports.sendAdminEmail = onCall(
  callableOptions,
  async (request) => {
    assertSafeProject();
    const {uid} = assertAdmin(request);
    /* Abuse ceiling, not a delivery quota. It was 200/day while Resend's free plan allowed 100:
       an organizer's ~200-invitation sends hit the wall on 2026-12-03 and 2026-12-09. Resend is
       now on a plan with no daily limit, so this only has to stop a runaway or hijacked session. */
    await enforceRateLimit("sendAdminEmail", request, 1000, 24 * 60 * 60 * 1000);
    return idempotent("sendAdminEmail", uid, request.data?.requestId, async () => {
      // Evaluation reports use current private data and the listing's saved recipient.
      // Keep arbitrary client HTML disabled for ordinary admin emails.
      if (request.data?.reportType != null) {
        if (!["listing-summary", "seller-report"].includes(request.data.reportType)) {
          throw new HttpsError("invalid-argument", "Unknown evaluation report type.");
        }
        const tourId = cleanText(request.data.tourId, 128, "tourId", true);
        const listingId = cleanText(request.data.listingId, 128, "listingId", true);
        if (/[.#$\[\]/]/.test(tourId + listingId)) {
          throw new HttpsError("invalid-argument", "Invalid tour or listing identifier.");
        }
        const tour = (await getDatabase().ref(`mrt_tours_private/${tourId}`).get()).val();
        const listing = tour?.listings?.find(l => l.id === listingId);
        if (!listing) throw new HttpsError("not-found", "Listing was not found on this tour.");
        const to = normalizeEmail(listing.agentEmail);
        if (!isValidEmail(to)) throw new HttpsError("failed-precondition", "This listing has no valid agent email.");
        const ratings = (await getDatabase().ref(`mrt_ratings_private/${tourId}/${listingId}`).get()).val();
        const count = Object.values(ratings || {}).filter(Boolean).length;
        if (!count) return {ok: true, skipped: true, reason: "no_evaluations"};
        const result = await sendTransactionalEmail({to,
          ...buildEvaluationEmail({tour: {...tour, id: tourId}, listing, ratings}),
        });
        return {ok: true, mocked: result.mocked === true, evaluationCount: count};
      }
      const to = normalizeEmail(request.data?.to);
      const subject = cleanText(request.data?.subject, 300, "subject", true);
      const text = cleanText(request.data?.text, 30000, "text", true);
      if (!isValidEmail(to)) throw new HttpsError("invalid-argument", "Recipient is invalid.");
      // The legacy client still builds rich HTML from mixed admin/public data. Until templates
      // move server-side, render client-requested messages as escaped text so no submitted value
      // can become executable email markup.
      const html = `<div style="font-family:system-ui,sans-serif;white-space:pre-wrap">${escapeHtml(text)}</div>`;
      const result = await sendTransactionalEmail({to, subject, text, html});
      return {ok: true, mocked: result.mocked === true};
    });
  },
);

function validListingForApproval(requestRecord, listingId) {
  const email = normalizeEmail(requestRecord.agentEmail || requestRecord.email);
  if (!isValidEmail(email)) {
    throw new HttpsError("invalid-argument", "The listing request has an invalid agent email.");
  }
  return {
    ...requestRecord,
    id: listingId,
    agentEmail: email,
    agent: cleanText(
      requestRecord.agent || requestRecord.agentName,
      160,
      "agent name",
      true,
    ),
    address: cleanText(requestRecord.address, 300, "address", true),
    order: Number(requestRecord.order || 0),
  };
}

exports.approveListingRequest = onCall(
  {...callableOptions, ...atomicWriteOptions},
  async (request) => {
    assertSafeProject();
    const {uid} = assertAdmin(request);
    return idempotent("approveListingRequest", uid, request.data?.requestId, async (requestId) => {
      const requestIdToApprove = cleanText(request.data?.listingRequestId, 128, "listingRequestId", true);
      const requestRef = getDatabase().ref(`mrt_listing_requests/${requestIdToApprove}`);
      const initialRequest = (await requestRef.get()).val();
      if (!initialRequest) throw new HttpsError("not-found", "Listing request was not found.");
      if (initialRequest.status === "approved") {
        return {ok: true, alreadyApproved: true, listingId: initialRequest.listingId};
      }
      if (initialRequest.status !== "pending") {
        throw new HttpsError("aborted", "This listing request is already being reviewed.");
      }
      const claimStartedAt = Date.now();
      let requestTransactionAttempts = 0;
      const requestClaim = await requestRef.transaction((current) => {
        requestTransactionAttempts += 1;
        // RTDB transactions may invoke the first local callback with null before reconciling
        // the server value. Seed only that first attempt from the just-read snapshot; a
        // subsequent null means the request was concurrently deleted and must abort.
        if (current === null && requestTransactionAttempts === 1) current = initialRequest;
        if (!current || current.status !== "pending") return;
        return {
          ...current,
          status: "approving",
          approvalToken: requestId,
          approvalStartedAt: claimStartedAt,
        };
      });
      if (!requestClaim.committed) {
        const current = requestClaim.snapshot.val();
        if (!current) throw new HttpsError("not-found", "Listing request was not found.");
        if (current.status === "approved") {
          return {ok: true, alreadyApproved: true, listingId: current.listingId};
        }
        throw new HttpsError("aborted", "This listing request is already being reviewed.");
      }

      const requestRecord = requestClaim.snapshot.val();
      try {
        const tourId = cleanText(requestRecord.tourId, 128, "tourId", true);
        const tourRef = getDatabase().ref(`mrt_tours_private/${tourId}`);
        const initialTourSnapshot = await tourRef.get();
        if (!initialTourSnapshot.exists()) {
          throw new HttpsError("not-found", "The selected tour was not found.");
        }
        const initialTour = initialTourSnapshot.val();
        const listingId = `listing_${stableHash(requestIdToApprove).slice(0, 20)}`;
        const listing = validListingForApproval(requestRecord, listingId);
        let nextTour;
        let alreadyInTour = false;
        let atCapacity = false;
        let tourTransactionAttempts = 0;
        const tourTransaction = await tourRef.transaction((current) => {
          tourTransactionAttempts += 1;
          alreadyInTour = false;
          atCapacity = false;
          if (current === null && tourTransactionAttempts === 1) current = initialTour;
          if (!current || current.cancelled) return;
          const listings = Array.isArray(current.listings) ? current.listings : [];
          if (listings.some((entry) => entry?.id === listingId)) {
            alreadyInTour = true;
            nextTour = current;
            return current;
          }
          const maxListings = Math.max(1, Number(current.maxListings) || 8);
          if (listings.length >= maxListings) {
            atCapacity = true;
            return;
          }
          nextTour = {
            ...current,
            listings: [...listings, {...listing, order: listings.length + 1}],
            version: Number(current.version || 0) + 1,
            updatedAt: Date.now(),
            updatedBy: uid,
          };
          return nextTour;
        });
        if (!tourTransaction.committed) {
          if (atCapacity) {
            throw new HttpsError("resource-exhausted", "The selected tour is at capacity.");
          }
          throw new HttpsError("not-found", "The selected tour was not found.");
        }
        nextTour = tourTransaction.snapshot.val();
        /* Reminders come from exactly one place: reconciling them against the tour. This used
           to key its own rows on the listing REQUEST id, while saveTour keys them on the tour
           and listing id — so an approved listing would have ended up with two rows per offset
           and its agent would have been emailed twice. Deriving from the tour means it does
           not matter how a listing arrived. */
        const now = Date.now();
        let reminderUpdates = {};
        try {
          const existingReminders = await loadRemindersByIds(
            candidateReminderIds({tour: nextTour, previous: null}),
          );
          reminderUpdates = reconcileTourReminders({
            tour: nextTour,
            previous: null,
            existing: existingReminders,
            now,
            actorUid: uid,
          }).updates;
        } catch (error) {
          logger.error("Reminder reconciliation failed on approval", {tourId, error: error?.message});
        }
        await commitActiveUpdates({
          [`mrt_tours_public/${tourId}`]: publicTourProjection(nextTour),
          [`mrt_listing_requests/${requestIdToApprove}/status`]: "approved",
          [`mrt_listing_requests/${requestIdToApprove}/listingId`]: listingId,
          [`mrt_listing_requests/${requestIdToApprove}/reviewedAt`]: now,
          [`mrt_listing_requests/${requestIdToApprove}/reviewedBy`]: uid,
          [`mrt_listing_requests/${requestIdToApprove}/approvalToken`]: null,
          [`mrt_listing_requests/${requestIdToApprove}/approvalStartedAt`]: null,
          ...reminderUpdates,
        });
        const tour = nextTour;
        let notificationStatus = "mocked";
        try {
          await sendTransactionalEmail({
            to: listing.agentEmail,
            subject: `Your listing is approved — ${tour.name}`,
            text: `${listing.address} has been approved for ${tour.name} on ${tour.date} at ${tour.time}.`,
            html: `<p><strong>${escapeHtml(listing.address)}</strong> has been approved for ${escapeHtml(tour.name)}.</p><p>${escapeHtml(tour.date)} at ${escapeHtml(tour.time)}</p>`,
          });
          notificationStatus = transactionalEmailIsLive() ? "sent" : "mocked";
        } catch (error) {
          notificationStatus = "failed";
          logger.error("Listing approval notification failed", {requestIdToApprove, error});
        }
        return {ok: true, listingId, version: nextTour.version, notificationStatus};
      } catch (error) {
        await requestRef.transaction((current) => {
          if (current?.status !== "approving" || current.approvalToken !== requestId) {
            return;
          }
          const restored = {...current, status: "pending"};
          delete restored.approvalToken;
          delete restored.approvalStartedAt;
          return restored;
        }).catch(() => {});
        throw error;
      }
    });
  },
);

exports.denyListingRequest = onCall(
  callableOptions,
  async (request) => {
    assertSafeProject();
    const {uid} = assertAdmin(request);
    return idempotent("denyListingRequest", uid, request.data?.requestId, async () => {
      const listingRequestId = cleanText(
        request.data?.listingRequestId,
        128,
        "listingRequestId",
        true,
      );
      const denialReason = cleanText(request.data?.denialReason || "", 1000, "denialReason");
      const ref = getDatabase().ref(`mrt_listing_requests/${listingRequestId}`);
      const record = (await ref.get()).val();
      if (!record) throw new HttpsError("not-found", "Listing request was not found.");
      if (record.status === "approved") {
        throw new HttpsError("failed-precondition", "An approved request cannot be denied.");
      }
      if (record.status === "denied") return {ok: true, alreadyDenied: true};
      const now = Date.now();
      await ref.update({
        status: "denied",
        denialReason,
        reviewedAt: now,
        reviewedBy: uid,
      });
      let notificationStatus = "mocked";
      const recipient = normalizeEmail(record.agentEmail || record.email);
      if (isValidEmail(recipient)) {
        try {
          await sendTransactionalEmail({
            to: recipient,
            subject: "Your listing request — MarketReady Tours",
            text: `Your listing request was not selected for this tour.${denialReason ? ` ${denialReason}` : ""}`,
            html: `<p>Your listing request was not selected for this tour.</p>${denialReason ? `<p>${escapeHtml(denialReason)}</p>` : ""}`,
          });
          notificationStatus = transactionalEmailIsLive() ? "sent" : "mocked";
        } catch (error) {
          notificationStatus = "failed";
          logger.error("Listing denial notification failed", {listingRequestId, error});
        }
      }
      return {ok: true, reviewedAt: now, notificationStatus};
    });
  },
);

function daysBetweenYmd(fromYmd, toYmd) {
  const from = Date.parse(`${fromYmd}T12:00:00Z`);
  const to = Date.parse(`${toYmd}T12:00:00Z`);
  return Math.floor((to - from) / (24 * 60 * 60 * 1000));
}

function optOutToken(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = stableHash(encoded, linkSigningKey());
  return `${encoded}.${signature}`;
}

function parseOptOutToken(token) {
  const [encoded, signature] = String(token || "").split(".");
  if (!encoded || !signature) throw new HttpsError("invalid-argument", "Opt-out link is invalid.");
  const legacy = SIGNING_SECRET.value();
  const current = timingSafeTextEqual(stableHash(encoded, linkSigningKey()), signature);
  const old = Boolean(legacy) && timingSafeTextEqual(stableHash(encoded, legacy), signature);
  if (!current && !old) {
    throw new HttpsError("permission-denied", "Opt-out link is invalid.");
  }
  const legacySigned = !current;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new HttpsError("invalid-argument", "Opt-out link is invalid.");
  }
  if (Number(payload.exp || 0) < Date.now()) {
    throw new HttpsError("deadline-exceeded", "Opt-out link has expired.");
  }
  if (payload.tourId != null && !/^[A-Za-z0-9_-]{1,128}$/.test(String(payload.tourId))) {
    throw new HttpsError("invalid-argument", "Opt-out link is invalid.");
  }
  if (legacySigned && (Date.now() > LEGACY_OPT_OUT_SUNSET_MS || Number(payload.exp) > LEGACY_OPT_OUT_SUNSET_MS)) {
    throw new HttpsError("permission-denied", "Opt-out link is invalid.");
  }
  return {...payload, legacySigned};
}

async function instantlyRequest(path, {method = "GET", body} = {}) {
  if (!instantlyIsLive()) {
    logger.info("Mock Instantly request", {path, method});
    return {id: `mock-${crypto.randomUUID()}`, mocked: true};
  }
  const apiKey = INSTANTLY_API_KEY.value();
  if (!apiKey) throw new Error("Instantly is not configured");
  const response = await fetch(`https://api.instantly.ai${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: body == null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    throw new Error(`Instantly request failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
  }
  return response.status === 204 ? {} : response.json();
}

exports.launchCampaign = onCall(
  {...callableOptions, secrets: [...callableOptions.secrets, LINK_SIGNING_KEY]},
  async (request) => {
    assertSafeProject();
    const {uid} = assertAdmin(request);
    return idempotent("launchCampaign", uid, request.data?.requestId, async () => {
      const tourId = cleanText(request.data?.tourId, 128, "tourId", true);
      const tour = (await getDatabase().ref(`mrt_tours_private/${tourId}`).get()).val();
      if (!tour || tour.cancelled) throw new HttpsError("not-found", "This tour is unavailable or cancelled.");
      const daysUntil = daysBetweenYmd(
        new Intl.DateTimeFormat("en-CA", {
          timeZone: APP_TIME_ZONE,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date()),
        tour.date,
      );
      let offsets;
      try {
        offsets = campaignOffsetsBeforeTour(daysUntil);
      } catch (error) {
        throw new HttpsError("failed-precondition", error.message);
      }
      const selectedIds = new Set(
        Array.isArray(request.data?.contactIds) ? request.data.contactIds.map(String) : [],
      );
      const contacts = (Array.isArray(tour.campaignContacts) ? tour.campaignContacts : [])
        .filter((contact) => !selectedIds.size || selectedIds.has(String(contact.id)))
        .filter((contact) => contact.status === "pending" && isValidEmail(contact.email));
      if (!contacts.length) throw new HttpsError("failed-precondition", "No pending contacts.");
      if (instantlyIsLive()) {
        const allowlist = secretAllowlist();
        const blocked = allowlistIsUnrestricted()
          ? null
          : contacts.find((contact) => !allowlist.has(normalizeEmail(contact.email)));
        if (blocked) {
          throw new HttpsError(
            "failed-precondition",
            "Dev live sending is restricted to allowlisted recipients.",
          );
        }
      }
      const templates = Array.isArray(request.data?.templates)
        ? request.data.templates.slice(0, 5)
        : Array.isArray(tour.campaignEmails) ? tour.campaignEmails : [];
      const steps = offsets.map((offset, index) => {
        const nextOffset = offsets[index + 1];
        const template = templates[index] || templates[templates.length - 1] || {};
        const body = cleanText(
          template.body || `Join the ${tour.name} tour.`,
          20000,
          "body",
        ).replaceAll("{{propertyAddress}}", "{{mrt_property_address}}");
        if (!body.includes("{{mrt_opt_out_token}}")) {
          throw new HttpsError(
            "failed-precondition",
            "Campaign templates must contain the signed opt-out link. Re-save the templates.",
          );
        }
        return {
          type: "email",
          delay: nextOffset == null ? 0 : nextOffset - offset,
          delay_unit: "days",
          variants: [{
            subject: cleanText(template.subject || `You're invited to ${tour.name}`, 300, "subject"),
            body,
          }],
        };
      });
      const campaign = await instantlyRequest("/api/v2/campaigns", {
        method: "POST",
        body: {
          name: `MRT ${tour.id} ${tour.date}`,
          campaign_schedule: {
            start_date: new Intl.DateTimeFormat("en-CA", {
              timeZone: APP_TIME_ZONE,
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
            }).format(new Date()),
            end_date: new Date(Date.parse(`${tour.date}T12:00:00Z`) - 86400000)
              .toISOString()
              .slice(0, 10),
            schedules: [{
              name: "Phoenix daytime",
              timing: {from: "09:00", to: "17:00"},
              days: {"0": true, "1": true, "2": true, "3": true, "4": true, "5": true, "6": true},
              timezone: APP_TIME_ZONE,
            }],
          },
          sequences: [{steps}],
          stop_on_reply: true,
          insert_unsubscribe_header: true,
          open_tracking: false,
          link_tracking: false,
        },
      });
      const campaignId = campaign.id;
      const leads = contacts.map((contact) => {
        const email = normalizeEmail(contact.email);
        const token = optOutToken({
          tourId,
          email,
          exp: Date.now() + 180 * 24 * 60 * 60 * 1000,
        });
        return {
          email,
          first_name: cleanText(contact.firstName || contact.name, 100, "first name"),
          last_name: cleanText(contact.lastName, 100, "last name"),
          phone: cleanText(contact.phone, 40, "phone"),
          custom_variables: {
            mrt_tour_id: tourId,
            mrt_contact_id: String(contact.id || ""),
            mrt_property_address: cleanText(contact.address, 300, "address"),
            mrt_opt_out_token: token,
          },
        };
      });
      await instantlyRequest("/api/v2/leads/add", {
        method: "POST",
        body: {campaign_id: campaignId, leads, skip_if_in_campaign: true},
      });
      await instantlyRequest(`/api/v2/campaigns/${encodeURIComponent(campaignId)}/activate`, {
        method: "POST",
      });
      const now = Date.now();
      await getDatabase().ref(`mrt_campaigns/${tourId}`).set({
        campaignId,
        status: campaign.mocked ? "mocked" : "active",
        offsets,
        contactCount: leads.length,
        createdAt: now,
        createdBy: uid,
      });
      const nextContacts = (tour.campaignContacts || []).map((contact) =>
        contacts.some((selected) => selected.id === contact.id)
          ? {...contact, status: "invited", invitedAt: now, campaignId}
          : contact,
      );
      await getDatabase().ref(`mrt_tours_private/${tourId}/campaignContacts`).set(nextContacts);
      return {ok: true, campaignId, mocked: campaign.mocked === true, contactCount: leads.length};
    });
  },
);

exports.optOut = onCall(
  {...callableOptions, enforceAppCheck: false, secrets: [...callableOptions.secrets, LINK_SIGNING_KEY]},
  async (request) => {
    assertSafeProject();
    await enforceRateLimit("optOut", request, 20, 24 * 60 * 60 * 1000);
    const payload = parseOptOutToken(request.data?.token);
    const email = normalizeEmail(payload.email);
    if (!isValidEmail(email)) throw new HttpsError("invalid-argument", "Email is invalid.");
    const suppressionKey = stableHash(email).slice(0, 48);
    const now = Date.now();
    /* The legacy value is guessable, so a legacy-signed link may only opt out someone who was
       actually invited to that tour. It cannot be used to suppress arbitrary addresses. */
    if (payload.legacySigned) {
      const invited = payload.tourId
        ? (await getDatabase().ref(`mrt_tours_private/${payload.tourId}/campaignContacts`).get()).val()
        : null;
      const list = Array.isArray(invited) ? invited : Object.values(invited || {});
      if (!list.some((contact) => normalizeEmail(contact?.email) === email)) {
        /* Same answer as a real opt-out, so the link cannot be used to probe who was
           invited to a tour. Nothing is written. */
        logger.warn("Ignored legacy-signed opt-out for an address not invited to the tour", {tourId: payload.tourId || null});
        return {ok: true};
      }
    }
    await getDatabase().ref(`mrt_suppressions/${suppressionKey}`).set({
      email,
      reason: "not_interested",
      tourId: payload.tourId || null,
      createdAt: now,
    });
    const tourRef = getDatabase().ref(`mrt_tours_private/${payload.tourId}`);
    const tour = (await tourRef.get()).val();
    if (tour?.campaignContacts) {
      const contacts = tour.campaignContacts.map((contact) =>
        normalizeEmail(contact.email) === email
          ? {...contact, status: "not_interested", optedOutAt: now}
          : contact,
      );
      await tourRef.child("campaignContacts").set(contacts);
    }
    const campaignId = tour?.campaignContacts?.find(
      (contact) => normalizeEmail(contact.email) === email,
    )?.campaignId;
    if (campaignId) {
      await instantlyRequest("/api/v2/leads", {
        method: "DELETE",
        body: {campaign_id: campaignId, emails: [email]},
      }).catch((error) => logger.error("Failed to remove opted-out Instantly lead", error));
    }
    return {ok: true};
  },
);

exports.updateIntakeStatus = onCall(callableOptions, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request);
  return idempotent("updateIntakeStatus", uid, request.data?.requestId, async () => {
    const intakeType = cleanText(request.data?.intakeType, 40, "intakeType", true);
    const intakeId = cleanText(request.data?.intakeId, 128, "intakeId", true);
    const status = cleanText(request.data?.status, 40, "status", true);
    const paths = {
      tour: "mrt_tour_requests",
      contact: "mrt_contact_requests",
    };
    if (!paths[intakeType] || !["pending", "contacted", "closed"].includes(status)) {
      throw new HttpsError("invalid-argument", "Unsupported intake status update.");
    }
    const ref = getDatabase().ref(`${paths[intakeType]}/${intakeId}`);
    if (!(await ref.get()).exists()) throw new HttpsError("not-found", "Request was not found.");
    const now = Date.now();
    await ref.update({status, updatedAt: now, updatedBy: uid});
    return {ok: true, status, updatedAt: now};
  });
});

exports.deleteIntake = onCall(callableOptions, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request, true);
  return idempotent("deleteIntake", uid, request.data?.requestId, async () => {
    const intakeType = cleanText(request.data?.intakeType, 40, "intakeType", true);
    const intakeId = cleanText(request.data?.intakeId, 128, "intakeId", true);
    const paths = {tour: "mrt_tour_requests", contact: "mrt_contact_requests"};
    if (!paths[intakeType]) throw new HttpsError("invalid-argument", "Unsupported intake type.");
    await getDatabase().ref(`${paths[intakeType]}/${intakeId}`).remove();
    return {ok: true};
  });
});

exports.approveSponsorSignup = onCall({...callableOptions, ...atomicWriteOptions}, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request);
  return idempotent("approveSponsorSignup", uid, request.data?.requestId, async () => {
    const signupId = cleanText(request.data?.signupId, 128, "signupId", true);
    const signupRef = getDatabase().ref(`mrt_sponsor_signups/${signupId}`);
    const signup = (await signupRef.get()).val();
    if (!signup) throw new HttpsError("not-found", "Sponsor signup was not found.");
    if (signup.status === "approved" && signup.sponsorId) {
      return {ok: true, alreadyApproved: true, sponsorId: signup.sponsorId};
    }
    const tourId = cleanText(signup.tourId, 128, "tourId", true);
    const tourRef = getDatabase().ref(`mrt_tours_private/${tourId}`);
    const tour = (await tourRef.get()).val();
    if (!tour || tour.cancelled) throw new HttpsError("not-found", "This tour is unavailable or cancelled.");
    const sponsorId = `sponsor_${stableHash(signupId).slice(0, 20)}`;
    const sponsor = {
      ...signup,
      id: sponsorId,
      signupId,
      paid: false,
      paymentStatus: "pending",
      approvedAt: Date.now(),
      approvedBy: uid,
    };
    delete sponsor.status;
    delete sponsor.submittedBy;
    const existingSponsors = Array.isArray(tour.sponsors) ? tour.sponsors : [];
    const sponsors = existingSponsors.some((entry) => entry.id === sponsorId)
      ? existingSponsors
      : [...existingSponsors, sponsor];
    const nextTour = {
      ...tour,
      sponsors,
      version: Number(tour.version || 0) + 1,
      updatedAt: Date.now(),
      updatedBy: uid,
    };
    await commitActiveUpdates({
      [`mrt_tours_private/${tourId}`]: nextTour,
      [`mrt_tours_public/${tourId}`]: publicTourProjection(nextTour),
      [`mrt_sponsor_signups/${signupId}/status`]: "approved",
      [`mrt_sponsor_signups/${signupId}/sponsorId`]: sponsorId,
      [`mrt_sponsor_signups/${signupId}/reviewedAt`]: Date.now(),
      [`mrt_sponsor_signups/${signupId}/reviewedBy`]: uid,
    });
    return {ok: true, sponsorId, sponsor, version: nextTour.version};
  });
});

exports.markSponsorPaid = onCall({...callableOptions, ...atomicWriteOptions}, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request);
  return idempotent("markSponsorPaid", uid, request.data?.requestId, async () => {
    const tourId = cleanText(request.data?.tourId, 128, "tourId", true);
    const sponsorId = cleanText(request.data?.sponsorId, 128, "sponsorId", true);
    const paid = request.data?.paid === true;
    const tourRef = getDatabase().ref(`mrt_tours_private/${tourId}`);
    const tour = (await tourRef.get()).val();
    if (!tour || tour.cancelled) throw new HttpsError("not-found", "This tour is unavailable or cancelled.");
    const sponsors = Array.isArray(tour.sponsors) ? tour.sponsors : [];
    const sponsorIndex = sponsors.findIndex((entry) => String(entry?.id) === sponsorId);
    if (sponsorIndex < 0) throw new HttpsError("not-found", "Sponsor was not found.");
    const previousSponsor = sponsors[sponsorIndex];
    const needsReview = !paid && sponsorsWithFunds([previousSponsor]).length > 0;
    const resolutionNote = typeof request.data?.resolutionNote === "string" ? request.data.resolutionNote.trim() : "";
    if (needsReview && (resolutionNote.length < 20 || resolutionNote.length > 2000 || request.data?.acknowledgeNoRefund !== true)) {
      throw new HttpsError("failed-precondition", "Before marking a paid sponsor unpaid, record how their payment was resolved (20–2000 characters) and confirm that this action does not issue a refund.");
    }
    const now = Date.now();
    const sponsor = {
      ...previousSponsor,
      paid,
      paymentStatus: paid ? "paid" : "pending",
      paymentMethod: paid ? "manual" : null,
      paidAt: paid ? now : null,
      paidBy: paid ? uid : null,
    };
    const nextSponsors = sponsors.map((entry, index) => index === sponsorIndex ? sponsor : entry);
    const nextTour = {
      ...tour,
      sponsors: nextSponsors,
      version: Number(tour.version || 0) + 1,
      updatedAt: now,
      updatedBy: uid,
    };
    const updates = {
      [`mrt_tours_private/${tourId}`]: nextTour,
      [`mrt_tours_public/${tourId}`]: publicTourProjection(nextTour),
    };
    if (needsReview) {
      // A separate private audit record survives removal of the sponsor or tour.
      const reviewId = getDatabase().ref("mrt_sponsor_payment_reviews").push().key;
      updates[`mrt_sponsor_payment_reviews/${reviewId}`] = {
        tourId, sponsorId, tourName: tour.name || "", tourDate: tour.date || "",
        sponsorName: previousSponsor.name || "", previousPayment: previousSponsor,
        resolutionNote, acknowledgedNoRefund: true, reviewedBy: uid, reviewedAt: now,
      };
    }
    if (sponsor.signupId) {
      updates[`mrt_sponsor_signups/${sponsor.signupId}/paymentStatus`] = sponsor.paymentStatus;
      updates[`mrt_sponsor_signups/${sponsor.signupId}/paid`] = paid;
      updates[`mrt_sponsor_signups/${sponsor.signupId}/paymentMethod`] = sponsor.paymentMethod;
      updates[`mrt_sponsor_signups/${sponsor.signupId}/paidAt`] = sponsor.paidAt;
      updates[`mrt_sponsor_signups/${sponsor.signupId}/paidBy`] = sponsor.paidBy;
      updates[`mrt_sponsor_signups/${sponsor.signupId}/updatedAt`] = now;
    }
    await commitActiveUpdates(updates);
    return {ok: true, paid, sponsor, version: nextTour.version};
  });
});

/* ── SPONSOR PAYMENTS (STRIPE) ──────────────────────────────────────────────────────────
   Three pieces:
     createSponsorPaymentLink  (admin)  — signs a long-lived token, emails the sponsor a link
                                          to OUR page
     createSponsorCheckout     (public) — verifies that token and mints a FRESH Stripe
                                          Checkout Session
     stripeWebhook             (Stripe) — the ONLY thing that marks a sponsor paid

   The emailed link points at our page rather than at the payment provider. That was forced
   by Clover's 15-minute sessions; it is kept because it made the move to Stripe invisible to
   sponsors holding an older link, and because the 30-day link is then not a payment
   credential. The session is minted at click time. */

function sponsorPayToken(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${stableHash(encoded, linkSigningKey())}`;
}

function parseSponsorPayToken(token) {
  const [encoded, signature] = String(token || "").split(".");
  if (!encoded || !signature) {
    throw new HttpsError("invalid-argument", "This payment link is invalid.");
  }
  if (!timingSafeTextEqual(stableHash(encoded, linkSigningKey()), signature)) {
    throw new HttpsError("permission-denied", "This payment link is invalid.");
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new HttpsError("invalid-argument", "This payment link is invalid.");
  }
  if (!payload || Number(payload.exp || 0) < Date.now()) {
    throw new HttpsError("failed-precondition", "This payment link has expired. Ask for a new one.");
  }
  return payload;
}

/* Locate an approved sponsor on a tour. Shared by the link and checkout callables so both
   agree on what "payable" means. */
async function loadPayableSponsor(tourId, sponsorId) {
  const tour = (await getDatabase().ref(`mrt_tours_private/${tourId}`).get()).val();
  if (!tour || tour.cancelled) throw new HttpsError("not-found", "This tour is unavailable or cancelled.");
  const sponsors = Array.isArray(tour.sponsors) ? tour.sponsors : [];
  const sponsor = sponsors.find((entry) => String(entry?.id) === String(sponsorId));
  if (!sponsor) throw new HttpsError("not-found", "Sponsor was not found on this tour.");
  if (sponsor.paid === true || sponsor.paymentStatus === "paid") {
    throw new HttpsError("failed-precondition", "This sponsorship is already paid.");
  }
  return {tour, sponsor};
}

exports.createSponsorPaymentLink = onCall({
  ...callableOptions,
  secrets: [...callableOptions.secrets, LINK_SIGNING_KEY],
}, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request);
  return idempotent("createSponsorPaymentLink", uid, request.data?.requestId, async () => {
    const tourId = cleanText(request.data?.tourId, 128, "tourId", true);
    const sponsorId = cleanText(request.data?.sponsorId, 128, "sponsorId", true);
    const plan = cleanText(request.data?.plan, 40, "plan", true);
    const details = cloverPlanDetails(plan); // rejects unknown plans before anything is sent
    const {tour, sponsor} = await loadPayableSponsor(tourId, sponsorId);
    const tourName = cleanText(tour.name, 160, "tour name", true);
    const amount = `$${(details.amountCents / 100).toFixed(2)}`;

    const email = normalizeEmail(sponsor.email);
    if (!isValidEmail(email)) {
      throw new HttpsError("failed-precondition", "This sponsor has no valid email address.");
    }

    /* 30 days: the link only identifies the sponsor. The checkout session it produces is
       short-lived and minted fresh on each visit, so a long-lived link is not a payment
       credential. */
    const token = sponsorPayToken({
      t: tourId, s: sponsorId, p: plan, exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    /* Token goes in the QUERY STRING, not inside the hash — the app reads it via
       location.search, matching the existing not-interested opt-out link convention. A
       `?t=` placed after `#/` would be invisible to location.search. */
    const url = `https://marketreadytours.com/?spt=${encodeURIComponent(token)}#/sponsor-pay`;

    await sendTransactionalEmail({
      to: email,
      subject: "Complete your MarketReady Tours sponsorship",
      text: `Hi ${sponsor.contactName || sponsor.name},\n\n` +
        `Thanks for sponsoring ${tourName}. You are booked as a ${details.label} at ${amount}.\n\n` +
        `Pay securely here:\n${url}\n\n` +
        `Your sponsorship goes live on the tour page as soon as payment clears. ` +
        `Payments are processed securely by Stripe.`,
      html: `<p style="margin:0 0 14px;">Hi ${escapeHtml(sponsor.contactName || sponsor.name)},</p>` +
        `<p style="margin:0 0 14px;">Thanks for sponsoring <strong>${escapeHtml(tourName)}</strong>. ` +
        `You are booked as a <strong>${escapeHtml(details.label)}</strong> at <strong>${escapeHtml(amount)}</strong>.</p>` +
        `<p style="margin:0 0 4px;">Use the button below to pay securely. Your sponsorship goes live on the ` +
        `tour page as soon as payment clears.</p>`,
      cta: {label: `Pay ${amount} securely`, url},
      footerNote: "Payments are processed securely by Stripe.",
    });

    return {ok: true, sent: true, email};
  });
});

exports.createSponsorCheckout = onCall({
  ...callableOptions,
  secrets: [STRIPE_API_KEY, LINK_SIGNING_KEY],
  /* One warm instance. Payments are rare, so without it every sponsor hit a ~4s cold start
     between clicking "pay" and seeing the checkout page. */
  minInstances: 1,
}, async (request) => {
  assertSafeProject();
  /* Deliberately NOT assertAdmin: the caller is the sponsor, who is anonymous. The signed
     token is the authorisation, and it only names a tour+sponsor+plan — the price is looked
     up server-side, so a tampered token cannot change what is charged. */
  const uid = assertAuthenticated(request);
  await enforceRateLimit("createSponsorCheckout", request, 20, 60 * 60 * 1000);

  const payload = parseSponsorPayToken(request.data?.token);
  const {tour, sponsor} = await loadPayableSponsor(payload.t, payload.s);
  const details = cloverPlanDetails(payload.p);

  /* These are cosmetic. The webhook is what actually records payment — a sponsor who never
     returns to the success URL is still marked paid, and hitting the success URL without
     paying records nothing. */
  const redirectUrls = {
    success: "https://marketreadytours.com/#/payment-success",
    failure: `https://marketreadytours.com/?spt=${encodeURIComponent(request.data.token)}#/sponsor-pay`,
  };
  let session;
  try {
    session = await createStripeCheckoutSession({
      apiKey: STRIPE_API_KEY.value(),
      plan: payload.p,
      sponsor,
      tour: {...tour, id: payload.t},
      successUrl: redirectUrls.success,
      cancelUrl: redirectUrls.failure,
    });
  } catch (error) {
    logger.error("Stripe checkout session failed", {tourId: payload.t, sponsorId: payload.s, error: error.message});
    throw new HttpsError("unavailable", "Payment could not be started. Please try again shortly.");
  }

  await loadPayableSponsor(payload.t, payload.s);
  /* Recorded BEFORE the sponsor is sent to Stripe, so an inbound webhook always finds a
     record to match — webhooks can arrive before the browser returns. */
  await getDatabase().ref(`mrt_sponsor_payments/${session.sessionId}`).set({
    checkoutSessionId: session.sessionId,
    tourId: payload.t,
    sponsorId: payload.s,
    plan: details.key,
    amountCents: details.amountCents,
    status: "pending",
    provider: "stripe",
    createdAt: Date.now(),
    createdBy: uid,
  });

  return {
    ok: true,
    url: session.url,
    amountCents: details.amountCents,
    planLabel: details.label,
    tourName: tour.name,
  };
});

exports.createSponsorInvoice = onCall({
  ...callableOptions,
  ...atomicWriteOptions,
  /* RESEND_API_KEY must be repeated here: spreading callableOptions and then setting
     `secrets` REPLACES the array rather than merging it, and this function sends email. */
  secrets: [SQUARE_ACCESS_TOKEN, SQUARE_LOCATION_ID, RESEND_API_KEY],
}, async (request) => {
  assertSafeProject();
  const {uid} = assertAdmin(request);
  if (!squareSandboxIsEnabled()) {
    throw new HttpsError(
      "failed-precondition",
      "Sponsor invoicing is disabled until the production Square integration is configured.",
    );
  }
  return idempotent("createSponsorInvoice", uid, request.data?.requestId, async () => {
    const signupId = cleanText(request.data?.signupId, 128, "signupId", true);
    const signupRef = getDatabase().ref(`mrt_sponsor_signups/${signupId}`);
    const signup = (await signupRef.get()).val();
    if (!signup) throw new HttpsError("not-found", "Sponsor signup was not found.");
    if (signup.status !== "approved" || !signup.sponsorId) {
      throw new HttpsError("failed-precondition", "Approve the sponsor before invoicing.");
    }
    if (signup.invoiceId) {
      const existing = (await getDatabase().ref(`mrt_invoices/${signup.invoiceId}`).get()).val();
      if (existing) {
        return {
          ok: true,
          invoiceId: existing.invoiceId,
          paymentUrl: existing.paymentUrl || "",
          amountCents: Number(existing.amountCents) || 0,
          currency: existing.currency || "USD",
          dueDate: existing.dueDate || "",
          mocked: existing.mocked === true,
          alreadyCreated: true,
        };
      }
    }
    const tourId = cleanText(signup.tourId, 128, "tourId", true);
    const tourRef = getDatabase().ref(`mrt_tours_private/${tourId}`);
    const tour = (await tourRef.get()).val();
    if (!tour || tour.cancelled) throw new HttpsError("not-found", "This tour is unavailable or cancelled.");
    const plan = sponsorPlanDetails(signup.paymentPlan || signup.plan);
    const dueDate = localYmd(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));

    let created;
    if (isEmulator) {
      created = {
        invoiceId: `dev-${crypto.randomUUID()}`,
        orderId: `dev-order-${crypto.randomUUID()}`,
        customerId: `dev-customer-${crypto.randomUUID()}`,
        paymentUrl: "",
        providerStatus: "UNPAID",
        amountCents: plan.amountCents,
        currency: "USD",
        plan: plan.key,
        planLabel: plan.label,
        dueDate,
        mocked: true,
      };
    } else {
      const accessToken = SQUARE_ACCESS_TOKEN.value();
      const locationId = SQUARE_LOCATION_ID.value();
      if (!accessToken || !locationId) {
        throw new HttpsError(
          "failed-precondition",
          "Square Sandbox credentials are not configured.",
        );
      }
      try {
        created = await createSquareSandboxInvoice({
          accessToken,
          locationId,
          signup: {...signup, id: signupId},
          tour,
          dueDate,
        });
      } catch (error) {
        logger.error("Square Sandbox invoice creation failed", {
          signupId,
          tourId,
          status: error.status || null,
          codes: error.codes || [],
        });
        throw new HttpsError(
          "failed-precondition",
          "Square Sandbox could not create the invoice. Check its credentials and location.",
        );
      }
    }

    const invoiceRecord = {
      ...created,
      signupId,
      sponsorId: signup.sponsorId,
      tourId,
      status: "invoiced",
      environment: isEmulator ? "emulator" : "sandbox",
      mocked: created.mocked === true,
      createdAt: Date.now(),
      createdBy: uid,
    };
    const sponsors = (tour.sponsors || []).map((sponsor) =>
      sponsor.id === signup.sponsorId
        ? {
            ...sponsor,
            paid: false,
            paymentStatus: "invoiced",
            invoiceId: created.invoiceId,
          }
        : sponsor,
    );
    const nextTour = {
      ...tour,
      sponsors,
      version: Number(tour.version || 0) + 1,
      updatedAt: Date.now(),
      updatedBy: uid,
    };
    await commitActiveUpdates({
      [`mrt_invoices/${created.invoiceId}`]: invoiceRecord,
      [`mrt_sponsor_signups/${signupId}/paymentStatus`]: "invoiced",
      [`mrt_sponsor_signups/${signupId}/invoiceId`]: created.invoiceId,
      [`mrt_sponsor_signups/${signupId}/paymentUrl`]: created.paymentUrl || null,
      [`mrt_sponsor_signups/${signupId}/updatedAt`]: Date.now(),
      [`mrt_tours_private/${tourId}`]: nextTour,
      [`mrt_tours_public/${tourId}`]: publicTourProjection(nextTour),
    });
    return {
      ok: true,
      invoiceId: created.invoiceId,
      paymentUrl: created.paymentUrl || "",
      amountCents: created.amountCents,
      currency: created.currency,
      dueDate: created.dueDate,
      mocked: created.mocked === true,
      alreadyCreated: false,
    };
  });
});

/* A terminal reminder keeps whatever nextAttemptAt it was created with, which is in the past.
   The scan below is orderByChild("nextAttemptAt").endAt(now).limitToFirst(100) — oldest first —
   so sent, expired and dead records keep coming back forever and, once 100 of them exist, they
   fill the entire window. Genuinely due reminders then sort behind them and are never seen: the
   worker goes quietly blind, which is the same shape of silent failure that let reminders stay
   broken for months. Two tours of eight listings produce 32 records, so this arrives quickly.
   Push terminal records past the window rather than deleting them, so the audit trail survives.
   9999-12-31, far beyond any real tour. */
const TERMINAL_NEXT_ATTEMPT_AT = 253402300799000;

async function processDueReminders() {
  try { await checkPublicTours(); } catch (error) {logger.error("Public tour reconciliation unavailable", {error: error.message});}
  try { await processEvaluationOutbox(); } catch (error) {logger.error("Evaluation outbox unavailable", {error: error.message});}
  assertSafeProject();
  const now = Date.now();
  const snapshot = await getDatabase()
    .ref("mrt_reminders")
    .orderByChild("nextAttemptAt")
    .endAt(now)
    .limitToFirst(100)
    .get();
  const reminders = snapshot.val() || {};
  /* This worker used to run completely silently: no log on scan, none on send, and the two
     `continue` paths below discard records without a trace. A scheduled job that reports HTTP
     200 while doing nothing is indistinguishable from a healthy one, which is how reminders
     stayed broken for months. Log the scan unconditionally so "ran and found nothing" and
     "never ran" stop looking identical. */
  const scanned = Object.keys(reminders).length;
  logger.info("processDueReminders scan", {due: scanned, now});
  let sent = 0, skipped = 0, expired = 0, failed = 0;
  for (const [id, reminder] of Object.entries(reminders)) {
    if (!reminder || !["pending", "failed"].includes(reminder.status)) {
      skipped += 1;
      logger.info("Reminder skipped: status not sendable", {id, status: reminder?.status});
      continue;
    }
    if (Number(reminder.expiresAt || 0) <= now) {
      expired += 1;
      logger.info("Reminder expired before it could send", {id, expiresAt: reminder.expiresAt});
      await getDatabase().ref(`mrt_reminders/${id}`).update({
        status: "expired",
        nextAttemptAt: TERMINAL_NEXT_ATTEMPT_AT,
        updatedAt: now,
      });
      continue;
    }
    const ref = getDatabase().ref(`mrt_reminders/${id}`);
    /* RTDB may invoke a transaction handler with `current === null` before the server value is
       available. Returning undefined there ABORTS the transaction rather than retrying it, so
       the original `if (!current) return;` dropped every valid reminder on every run — the
       worker scanned, found work, claimed nothing, and reported success. Read the record first
       so a genuine deletion is still distinguishable from a not-yet-loaded null, then fall back
       to that server value if the handler is called with null. Without the explicit get(), the
       fallback could resurrect a reminder deleted between the scan and the claim. */
    const fresh = (await ref.get()).val();
    if (!fresh) {
      skipped += 1;
      logger.info("Reminder vanished between scan and claim", {id});
      continue;
    }
    const claim = await ref.transaction((current) => {
      const value = current === null ? fresh : current;
      if (
        !value ||
        !["pending", "failed"].includes(value.status) ||
        Number(value.nextAttemptAt || 0) > now
      ) {
        return;
      }
      return {...value, status: "processing", claimedAt: now, updatedAt: now};
    });
    if (!claim.committed) {
      /* Another worker claimed it, or the record moved out from under us. Benign, but it was
         previously indistinguishable from "found nothing" — which is what made the silent
         failure impossible to diagnose from logs alone. */
      skipped += 1;
      logger.info("Reminder claim not committed", {id, status: reminder.status});
      continue;
    }
    const claimed = claim.snapshot.val();
    const latestTour = (await getDatabase().ref(`mrt_tours_private/${claimed.tourId}`).get()).val();
    if (!latestTour || latestTour.cancelled) {
      await ref.update({status:'cancelled', nextAttemptAt:TERMINAL_NEXT_ATTEMPT_AT});
      skipped += 1; continue;
    }
    try {
      await sendTransactionalEmail({
        to: claimed.agentEmail,
        /* Keyed on the reminder id, which is a stableHash of requestId+hoursAhead — the same
           across every retry of this one reminder, and different for every other. The payload
           below is derived purely from the stored record, so a retry sends Resend a byte-identical
           request and it returns the original result instead of mailing the agent again. */
        idempotencyKey: `reminder/${id}`,
        subject: `${claimed.hoursAhead} hour reminder — ${claimed.tourName}`,
        text: `${claimed.tourName} is coming up. Your listing: ${claimed.address}`,
        html: `<p>Hello ${escapeHtml(claimed.agentName)},</p><p><strong>${escapeHtml(claimed.tourName)}</strong> is coming up.</p><p>${escapeHtml(claimed.address)}</p>`,
      });
      await ref.update({
        status: "sent",
        sentAt: Date.now(),
        nextAttemptAt: TERMINAL_NEXT_ATTEMPT_AT,
        updatedAt: Date.now(),
      });
      sent += 1;
      logger.info("Reminder sent", {id, to: claimed.agentEmail, hoursAhead: claimed.hoursAhead});
    } catch (error) {
      const attempts = Number(claimed.attempts || 0) + 1;
      const isDead = attempts >= 5;
      failed += 1;
      logger.error("Reminder send failed", {id, attempts, dead: isDead, error: error?.message});
      await ref.update({
        status: isDead ? "dead" : "failed",
        attempts,
        lastError: cleanText(error.message, 500, "error"),
        nextAttemptAt: isDead
          ? TERMINAL_NEXT_ATTEMPT_AT
          : Date.now() + Math.min(60, 2 ** attempts) * 60 * 1000,
        updatedAt: Date.now(),
      });
    }
  }
  logger.info("processDueReminders done", {scanned, sent, skipped, expired, failed});
  return {scanned, sent, skipped, expired, failed};
}

exports.processReminders = onSchedule(
  {
    region: REGION,
    schedule: "every 5 minutes",
    timeoutSeconds: 540,
    timeZone: APP_TIME_ZONE,
    /* Scheduled functions do not inherit callableOptions, so this needs the Resend secret
       declared explicitly. Without it the send still "succeeds" — it silently falls back to the
       legacy Gmail relay, which is unbranded and spam-filtered — and the only sign is a WARNING
       buried in the logs. Observed on the first live reminder, 2026-08-14. */
    secrets: [RESEND_API_KEY],
  },
  processDueReminders,
);

exports.processRemindersNow = onCall(
  {
    ...callableOptions,
  },
  async (request) => {
    assertAdmin(request);
    await processDueReminders();
    return {ok: true};
  },
);

function verifySquareWebhook(rawBody, signature, secret, notificationUrl) {
  if (!signature || !secret || !notificationUrl) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(notificationUrl, "utf8"), Buffer.from(rawBody)]))
    .digest("base64");
  return timingSafeTextEqual(expected, signature);
}

function verifyStaticWebhookSecret(provided, secret) {
  if (!provided || !secret) return false;
  return timingSafeTextEqual(provided, secret);
}

function webhookFailure(response, error, provider) {
  if (error instanceof HttpsError && error.code === "failed-precondition") {
    response.status(503).send("disabled");
    return;
  }
  logger.error(`${provider} webhook failed`, error);
  response.status(500).send("failed");
}

exports.instantlyWebhook = onRequest(
  {region: REGION, secrets: [INSTANTLY_WEBHOOK_SECRET]},
  async (request, response) => {
    try {
      assertSafeProject();
      // Instantly supports configured custom delivery headers. Configure this exact header
      // on the subscription; do not place the secret in the webhook URL.
      const providedSecret = request.get("x-mrt-webhook-secret");
      if (!verifyStaticWebhookSecret(providedSecret, INSTANTLY_WEBHOOK_SECRET.value())) {
        response.status(401).send("invalid signature");
        return;
      }
      const event = request.body || {};
      const eventId = cleanText(event.id || request.get("x-event-id"), 160, "event id", true);
      const eventRef = getDatabase().ref(`mrt_webhook_events/instantly/${eventId}`);
      const claim = await eventRef.transaction((current) =>
        current ? undefined : {receivedAt: Date.now(), eventType: event.event_type || "unknown"},
      );
      if (!claim.committed) {
        response.status(204).send();
        return;
      }
      const email = normalizeEmail(event.lead_email);
      const tourId = cleanText(event.mrt_tour_id || event.payload?.mrt_tour_id, 128, "tour id");
      if (["lead_unsubscribed", "lead_not_interested"].includes(event.event_type) && email) {
        const suppressionKey = stableHash(email).slice(0, 48);
        await getDatabase().ref(`mrt_suppressions/${suppressionKey}`).set({
          email,
          tourId: tourId || null,
          reason: event.event_type,
          createdAt: Date.now(),
        });
      }
      if (tourId && email) {
        const tourRef = getDatabase().ref(`mrt_tours_private/${tourId}/campaignContacts`);
        const contacts = (await tourRef.get()).val();
        if (Array.isArray(contacts)) {
          const statusMap = {
            email_sent: "invited",
            email_bounced: "bounced",
            lead_unsubscribed: "not_interested",
            lead_not_interested: "not_interested",
            reply_received: "replied",
          };
          const status = statusMap[event.event_type];
          if (status) {
            await tourRef.set(
              contacts.map((contact) =>
                normalizeEmail(contact.email) === email
                  ? {...contact, status, statusUpdatedAt: Date.now()}
                  : contact,
              ),
            );
          }
        }
      }
      await eventRef.update({processedAt: Date.now()});
      response.status(204).send();
    } catch (error) {
      webhookFailure(response, error, "Instantly");
    }
  },
);

/* Marks a sponsor paid from a verified provider event. Shared by stripeWebhook and the
   retiring cloverWebhook so both record a payment identically.
   Providers deliver the same event more than once, and Stripe may deliver two different
   events for one payment, so this is keyed on our own payment record: once it is `paid`
   every later call is a no-op. The tour, sponsor and plan come from that record, never from
   the event. A payment landing on a cancelled tour is captured as a refund task and the
   organizer is told, without republishing the tour. */
async function recordSponsorPayment(sessionId, {provider, eventId, eventType, paymentId, amountTotalCents = null}) {
  const paymentIdField = provider === "stripe" ? "stripePaymentIntentId" : "cloverPaymentId";
  await atomicState(state => {
    const stored = state.mrt_sponsor_payments?.[sessionId];
    if (!stored || stored.status === 'paid') return state;
    const now = Date.now();
    setStatePath(state, `mrt_webhook_events/${provider}/${eventId}`, {receivedAt:now, processedAt:now, type:eventType || 'unknown'});
    Object.assign(stored, {status:'paid', paidAt:now, [paymentIdField]:paymentId || null});
    if (Number.isFinite(amountTotalCents)) {
      stored.amountTotalCents = amountTotalCents;
      if (amountTotalCents !== stored.amountCents) {
        logger.error(`${provider} payment requires manual review: charged amount differs from plan`, {sessionId, expected:stored.amountCents, charged:amountTotalCents});
        stored.needsReview = true;
      }
    }
    const tour = state.mrt_tours_private?.[stored.tourId];
    if (!tour) {
      logger.error(`${provider} payment requires manual review: tour missing`, {sessionId, tourId:stored.tourId});
      stored.needsReview = true; return state;
    }
    const sponsors = tour.sponsors || [];
    const sponsor = sponsors.find(s=>s.id === stored.sponsorId);
    if (sponsor) Object.assign(sponsor, {paid:true, paymentStatus:'paid', paymentMethod:provider, paidAt:now, paymentRef:paymentId || sessionId});
    tour.version = Number(tour.version || 0) + 1; tour.updatedAt = now;
    if (tour.cancelled) {
      const tasks = refundTasks(tour, {[sessionId]:stored});
      // The builder includes unmatched manual sponsors; only add this new payment task.
      const taskId = 'payment_' + sessionId;
      tour.cancellation.refundTasks ||= {};
      tour.cancellation.refundTasks[taskId] = tasks[taskId];
      const jobId = 'cancelled_payment_' + sessionId;
      setStatePath(state, `mrt_email_outbox/${jobId}`, emailJob(jobId, cancellationMessage(tour, {[taskId]:tasks[taskId]}, tour.cancellation.notificationEmail, true), now));
    }
    setStatePath(state, `mrt_tours_public/${tour.id}`, publicTourProjection(tour));
    return state;
  });
}

/* The authoritative signal that a sponsorship is paid, for Stripe.
   Not the browser redirect: a sponsor who closes the tab after paying is still recorded, and
   a forged success URL records nothing. Every request must carry a valid Stripe-Signature;
   unlike Clover, Stripe sends no unsigned registration probe, so nothing unsigned is
   acknowledged. Events for sessions this app did not create (the Stripe account may serve
   other products) are acknowledged and ignored, so Stripe does not retry them for days. */
exports.stripeWebhook = onRequest(
  {region: REGION, ...atomicWriteOptions, secrets: [STRIPE_WEBHOOK_SECRET, STRIPE_API_KEY]},
  async (request, response) => {
    try {
      assertSafeProject();
      const signatureHeader = request.get("stripe-signature");
      if (!verifyStripeWebhook(request.rawBody, signatureHeader, STRIPE_WEBHOOK_SECRET.value())) {
        logger.warn("Stripe webhook: missing or invalid signature", {
          signed: Boolean(signatureHeader),
        });
        response.status(400).send("invalid signature");
        return;
      }

      const event = request.body || {};
      const type = cleanText(event.type, 80, "event type") || "";
      const session = event.data?.object || {};
      if (!type.startsWith("checkout.session.")) {
        response.status(200).json({ok: true, ignored: true});
        return;
      }
      const sessionId = cleanText(session.id, 160, "checkout session id");
      /* Session ids become database keys below. Anything that is not a plain Stripe id is
         not ours and must not reach a path. */
      if (!sessionId || !/^cs_[A-Za-z0-9_]{1,150}$/.test(sessionId)) {
        response.status(200).json({ok: true, ignored: true});
        return;
      }
      const paymentRef = getDatabase().ref(`mrt_sponsor_payments/${sessionId}`);
      const payment = (await paymentRef.get()).val();
      if (!payment || payment.provider !== "stripe") {
        logger.info("Stripe webhook: checkout session is not a sponsor payment — acknowledging", {type});
        response.status(200).json({ok: true, ignored: true});
        return;
      }

      if (sessionRequiresFulfillment(type, session)) {
        const eventId = cleanText(event.id, 160, "event id") || `${sessionId}:${type}`;
        await recordSponsorPayment(sessionId, {
          provider: "stripe",
          eventId: eventId.replace(/[.#$\[\]/]/g, "_"),
          eventType: type,
          paymentId: cleanText(typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id, 160, "payment id"),
          amountTotalCents: Number.isFinite(session.amount_total) ? session.amount_total : null,
        });
        /* A payment that lands after its tour was cancelled is refunded straight away. A
           no-op for a live tour. */
        await issueAutomaticRefunds(payment.tourId);
        response.status(200).json({ok: true});
        return;
      }

      /* Not fulfilled: a delayed payment still pending, one that failed, or a session that
         expired unpaid. Never downgrade a record that is already paid. */
      const outcome = {
        "checkout.session.async_payment_failed": "declined",
        "checkout.session.expired": "expired",
      }[type];
      if (outcome && payment.status === "pending") {
        await paymentRef.update({status: outcome, providerStatus: type, updatedAt: Date.now()});
      }
      response.status(200).json({ok: true});
    } catch (error) {
      webhookFailure(response, error, "stripe");
    }
  },
);

/* RETIRING — Clover no longer starts checkouts; see stripeWebhook above. Kept so a Clover
   checkout opened before the switch is still recorded.
   The authoritative signal that a sponsorship is paid.
   Not the browser redirect: a sponsor who closes the tab after paying is still recorded, and
   a forged success URL records nothing. Clover may deliver the same event more than once, so
   replays are claimed in mrt_webhook_events/clover/{id} and ignored. */
exports.cloverWebhook = onRequest(
  {region: REGION, ...atomicWriteOptions, secrets: [CLOVER_WEBHOOK_SECRET]},
  async (request, response) => {
    try {
      assertSafeProject();
      const event = request.body || {};

      /* Clover verifies the callback URL when it is first registered, BEFORE any signing
         secret exists — so that request is necessarily unsigned and must be answered before
         the signature check, or registration fails with "Webhook url verification failed".
         Echoing the code back is safe: the request carries no payment data, changes no state,
         and cannot mark anything paid. The code is logged so it can be pasted into Clover's
         dashboard if they ask for it rather than auto-verifying. */
      const verificationCode = cleanText(event.verificationCode, 200, "verification code");
      if (verificationCode) {
        logger.info("Clover webhook verification request", {verificationCode});
        response.status(200).json({verificationCode});
        return;
      }

      const signatureHeader = request.get("clover-signature") || request.get("Clover-Signature");

      /* No signature means this cannot be a payment notification — Clover signs those. It is
         a registration probe, so acknowledge it. Nothing is read from the body and no state
         changes, so a forged unsigned request achieves nothing but a 200. Rejecting these is
         what made URL registration fail with "Webhook url verification failed". */
      if (!signatureHeader) {
        response.status(200).json({ok: true});
        return;
      }

      if (!verifyCloverWebhook(
        request.rawBody,
        signatureHeader,
        CLOVER_WEBHOOK_SECRET.value(),
      )) {
        logger.warn("Clover webhook: signature present but invalid", {
          signaturePrefix: String(signatureHeader).slice(0, 24),
          bodyKeys: Object.keys(event || {}).join(","),
        });
        response.status(401).send("invalid signature");
        return;
      }

      /* Clover's real payment event, observed 2026-08-11:
           {"type":"PAYMENT","id":"HH9WJGZHFJAFE","merchantId":"THMY50ENDR0T1",
            "created":1786486997.237,"status":"APPROVED","message":"Approved for 4975",
            "checkoutSessionId":"88f9af83-b1aa-4b36-a7bf-b58a4c73731f"}
         The documented field names were correct. Its verification/test ping is {"test":"dummy"}.

         NOTE: Clover sends NO webhook when a payment is VOIDED or REFUNDED — confirmed by
         voiding that transaction and observing no event. Reversals are therefore invisible
         here, and a refunded sponsor stays marked paid until an admin clicks Mark Unpaid. */

      /* Clover sends SIGNED verification and test pings that carry no checkout session.
         Requiring one threw a TypeError and returned 500, which Clover surfaced as
         "Webhook url verification failed". Acknowledge anything without a session id —
         there is nothing to reconcile, so there is nothing to do. */
      let sessionId = cleanText(
        event.checkoutSessionUuid || event.checkoutSessionId || event.data?.checkoutSessionId,
        160, "checkout session id",
      );

      /* Clover's test ping is only {"test":"dummy"}, so a REAL payment event's field names
         have never been observed — the names above come from their documentation. If none
         match, fall back to scanning every string in the payload for one that equals a
         checkout session we are actually waiting on. Nothing is trusted from the payload
         except the id itself: the amount, tour and sponsor all come from our own record. */
      if (!sessionId) {
        const candidates = [];
        const walk = (node, depth) => {
          if (depth > 4 || node == null) return;
          if (typeof node === "string") { candidates.push(node); return; }
          if (Array.isArray(node)) { node.forEach((v) => walk(v, depth + 1)); return; }
          if (typeof node === "object") Object.values(node).forEach((v) => walk(v, depth + 1));
        };
        walk(event, 0);
        for (const candidate of candidates) {
          if (!/^[A-Za-z0-9-]{8,160}$/.test(candidate)) continue;
          const hit = (await getDatabase().ref(`mrt_sponsor_payments/${candidate}`).get()).val();
          if (hit && hit.status === "pending") {
            sessionId = candidate;
            logger.warn("Clover webhook: session id found by fallback scan, not by field name", {
              sessionId, bodyKeys: Object.keys(event || {}).join(","),
            });
            break;
          }
        }
      }

      if (!sessionId) {
        logger.info("Clover webhook: no checkout session on this event — acknowledging", {
          type: event.type || "(none)",
        });
        response.status(200).json({ok: true});
        return;
      }
      const eventId = cleanText(
        event.id || event.paymentUuid || `${sessionId}:${event.status || "unknown"}`,
        160, "event id", true,
      );

      const paymentRef = getDatabase().ref(`mrt_sponsor_payments/${sessionId}`);
      const payment = (await paymentRef.get()).val();
      if (!payment) {
        logger.warn("Clover webhook for an unknown checkout session", {sessionId});
        response.status(204).send();
        return;
      }

      /* Clover documents status as APPROVED/DECLINED but a real event has never been seen,
         so a few plausible aliases are accepted. The default stays NOT-approved: an
         unrecognised status leaves the sponsor unpaid, which an admin can correct with Mark
         Paid. The opposite default would mark sponsors paid on an event we did not
         understand, so the conservative direction is deliberate. */
      const statusText = String(
        event.status || event.paymentStatus || event.result || "",
      ).toUpperCase();
      const approved = ["APPROVED", "SUCCESS", "PAID", "SUCCEEDED"].includes(statusText);
      if (!approved) {
        logger.warn("Clover webhook: event not treated as approved", {
          sessionId, statusText: statusText || "(none)",
        });
        if (payment.status === 'paid') { response.status(200).send("ok"); return; }
        await paymentRef.update({
          status: "declined",
          providerStatus: cleanText(event.status, 40, "status"),
          updatedAt: Date.now(),
        });
        response.status(200).send("ok");
        return;
      }

      await recordSponsorPayment(sessionId, {
        provider: "clover",
        eventId,
        eventType: event.type || "unknown",
        paymentId: cleanText(event.paymentUuid || event.paymentId || event.id, 160, "payment id"),
      });

      response.status(200).send("ok");
    } catch (error) {
      webhookFailure(response, error, "clover");
    }
  },
);

exports.squareWebhook = onRequest(
  {region: REGION, ...atomicWriteOptions, secrets: [SQUARE_WEBHOOK_SECRET, SQUARE_WEBHOOK_URL]},
  async (request, response) => {
    try {
      assertSafeProject();
      const signature = request.get("x-square-hmacsha256-signature");
      if (!verifySquareWebhook(
        request.rawBody,
        signature,
        SQUARE_WEBHOOK_SECRET.value(),
        SQUARE_WEBHOOK_URL.value(),
      )) {
        response.status(401).send("invalid signature");
        return;
      }
      const event = request.body || {};
      const eventId = cleanText(event.event_id || event.id, 160, "event id", true);
      const providerInvoice = event.data?.object?.invoice || {};
      const invoiceId = cleanText(
        providerInvoice.id || event.data?.id || event.invoice_id,
        160,
        "invoice id",
        true,
      );
      const providerStatus = cleanText(providerInvoice.status, 40, "provider status");
      const paymentStatus =
        event.type === "invoice.payment_made" && providerStatus === "PAID"
          ? "paid"
          : event.type === "invoice.payment_made"
            ? "partially_paid"
            : ["invoice.refunded", "refund.updated"].includes(event.type)
              ? "refunded"
              : null;
      await atomicState(state => {
        if (state.mrt_webhook_events?.square?.[eventId]) return state;
        const invoice = state.mrt_invoices?.[invoiceId];
        if (!invoice) throw new Error("Unknown invoice");
        const now = Date.now();
        if (paymentStatus) {
          Object.assign(invoice, {status:paymentStatus, providerStatus:providerStatus || null, updatedAt:now});
          const signup = state.mrt_sponsor_signups?.[invoice.signupId];
          if (signup) Object.assign(signup, {paymentStatus, paid:paymentStatus === 'paid', updatedAt:now});
          const tour = state.mrt_tours_private?.[invoice.tourId];
          if (tour) {
            for (const sponsor of tour.sponsors || []) {
              if (sponsor.signupId === invoice.signupId) Object.assign(sponsor, {paymentStatus, paid:paymentStatus === 'paid'});
            }
            tour.version = Number(tour.version || 0) + 1; tour.updatedAt = now;
            if (tour.cancelled && ['paid','partially_paid'].includes(paymentStatus)) {
              const taskId = 'invoice_' + invoiceId;
              const task = refundTasks(tour, {}, {[invoiceId]:invoice})[taskId];
              tour.cancellation.refundTasks ||= {};
              tour.cancellation.refundTasks[taskId] = task;
              const jobId = 'cancelled_square_' + eventId;
              setStatePath(state, `mrt_email_outbox/${jobId}`, emailJob(jobId, cancellationMessage(tour, {[taskId]:task}, tour.cancellation.notificationEmail, true), now));
            }
            setStatePath(state, `mrt_tours_public/${tour.id}`, publicTourProjection(tour));
          } else if (['paid','partially_paid'].includes(paymentStatus)) invoice.needsReview = true;
        }
        setStatePath(state, `mrt_webhook_events/square/${eventId}`, {receivedAt:now, processedAt:now, type:event.type || 'unknown'});
        return state;
      });
      response.status(204).send();
    } catch (error) {
      webhookFailure(response, error, "Square");
    }
  },
);
