"use strict";

/* Stripe Checkout adapter for sponsor payments. Replaced the Clover adapter, which was
 * removed in December 2026 when the Clover merchant account was closed.
 *
 * SHAPE
 *   Same three-step flow as before: the emailed link points at OUR page, the page asks
 *   createSponsorCheckout for a Stripe-hosted Checkout Session at the moment of the click,
 *   and the signed webhook is the only thing that marks a sponsor paid. Stripe sessions can
 *   live up to 24 hours, but keeping our own page in front means links already in sponsors'
 *   inboxes keep working across the provider change.
 *
 * NO SDK
 *   One POST and one HMAC, written the same way as the Resend adapter so they can
 *   be tested without a network or an account. The API version is pinned per request, so a
 *   change to the account's default version cannot alter behaviour.
 *
 * AUTHORITY
 *   The price comes from the plan key, looked up here. The client never supplies an amount.
 */

const crypto = require("node:crypto");
const {cleanText, isValidEmail, normalizeEmail} = require("./domain");
/* Amounts are the single source of truth for what a sponsor is charged, and are looked up
   server-side from the plan key. The client never supplies a price. Mirrors SPONSOR_PLANS in
   square.js; keep the two in step. */
const SPONSOR_PLANS = Object.freeze({
  full: Object.freeze({key: "full", label: "Full Sponsor", amountCents: 19900}),
  half: Object.freeze({key: "half", label: "Half (1/2) Sponsor", amountCents: 9950}),
  split: Object.freeze({key: "split", label: "Quarter (1/4) Sponsor", amountCents: 4975}),
});

const STRIPE_API_BASE_URL = "https://api.stripe.com";
const CHECKOUT_SESSIONS_PATH = "/v1/checkout/sessions";
const REFUNDS_PATH = "/v1/refunds";
const STRIPE_API_VERSION = "2026-11-18.endive";
/* Groups these sessions in the Stripe Dashboard. A label, not a secret. */
const INTEGRATION_IDENTIFIER = "mrt_sponsor_checkout_qhzvkbtw";
/* An hour is long enough to find a card and short enough that a checkout left open does not
   outlive a tour being cancelled by much. Stripe allows 30 minutes to 24 hours. */
const SESSION_LIFETIME_SECONDS = 60 * 60;

function sponsorPlanDetails(value) {
  const key = String(value || "").trim().toLowerCase();
  const plan = SPONSOR_PLANS[key];
  if (!plan) throw new TypeError("Unsupported sponsorship payment plan");
  return {...plan};
}

/* Stripe signs webhooks with a `Stripe-Signature` header of comma-separated entries:
     t=<unix-seconds>,v1=<hex hmac>[,v1=<hex hmac>][,v0=...]
   The HMAC is SHA-256 over `${t}.${rawBody}` keyed with the endpoint's whsec_ secret. Two v1
   entries appear while a secret is being rolled; one valid entry is enough. Unknown entries
   and any order must be tolerated, and schemes other than v1 ignored. */
function parseStripeSignatureHeader(header) {
  const out = {timestamp: null, signatures: []};
  for (const part of String(header || "").split(",")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!value) continue;
    if (key === "t") out.timestamp = value;
    else if (key === "v1") out.signatures.push(value);
  }
  return out;
}

function timingSafeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/* Pass rawBody exactly as received. Re-serialising parsed JSON changes the bytes and breaks
   the digest. `toleranceSeconds` bounds replay of a captured request. */
function verifyStripeWebhook(rawBody, header, secret, {toleranceSeconds = 300, nowMs} = {}) {
  if (!rawBody || !header || !secret) return false;
  const {timestamp, signatures} = parseStripeSignatureHeader(header);
  if (!timestamp || !signatures.length) return false;

  const tsSeconds = Number(timestamp);
  if (!Number.isFinite(tsSeconds)) return false;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (Math.abs(now / 1000 - tsSeconds) > toleranceSeconds) return false;

  const payload = Buffer.concat([
    Buffer.from(`${timestamp}.`, "utf8"),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), "utf8"),
  ]);
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return signatures.some((candidate) => timingSafeHexEqual(expected, candidate));
}

/* Stripe's fulfillment rule: act on checkout.session.completed and
   checkout.session.async_payment_succeeded, and only when payment_status is not "unpaid".
   A delayed payment method completes the session while the money is still pending, so
   fulfilling on the completed event alone would mark a sponsor paid for a payment that can
   still fail. A missing status is treated as unpaid: the safe direction is NOT paid. */
function sessionRequiresFulfillment(eventType, session) {
  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(eventType)) return false;
  const status = session && session.payment_status;
  return Boolean(status) && status !== "unpaid";
}

/* Create a Stripe-hosted Checkout Session. Returns the URL to send the sponsor to and the
   session id, which the webhook echoes back and which payment records are keyed on. */
async function createStripeCheckoutSession({
  apiKey,
  plan,
  sponsor,
  tour,
  successUrl,
  cancelUrl,
  idempotencyKey = null,
  nowMs,
  fetchImpl = fetch,
  timeoutMs = 15000,
}) {
  if (!apiKey) throw new TypeError("Stripe API key is required");
  if (!successUrl || !cancelUrl) throw new TypeError("Stripe success and cancel URLs are required");

  const details = sponsorPlanDetails(plan);
  const email = normalizeEmail(sponsor && sponsor.email);
  if (!isValidEmail(email)) throw new TypeError("A valid sponsor email is required");

  const tourName = cleanText((tour && tour.name) || "MarketReady Tour", 160, "tour name", true);
  const tourId = cleanText(tour && tour.id, 128, "tour id", true);
  const sponsorId = cleanText(sponsor && sponsor.id, 128, "sponsor id", true);
  const tourDate = cleanText((tour && tour.date) || "", 40, "tour date");
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();

  const form = new URLSearchParams();
  form.set("mode", "payment");
  form.set("integration_identifier", INTEGRATION_IDENTIFIER);
  form.set("line_items[0][quantity]", "1");
  form.set("line_items[0][price_data][currency]", "usd");
  form.set("line_items[0][price_data][unit_amount]", String(details.amountCents));
  form.set("line_items[0][price_data][product_data][name]", `${details.label} — ${tourName}`);
  if (tourDate) form.set("line_items[0][price_data][product_data][description]", `Tour date: ${tourDate}`);
  form.set("customer_email", email);
  form.set("client_reference_id", `${tourId}:${sponsorId}`.slice(0, 200));
  /* The same references on the session and on the payment, so either can be traced back
     from the Stripe Dashboard. Nothing here is trusted on the way back in: the webhook reads
     tour, sponsor and amount from our own record, keyed by session id. */
  for (const prefix of ["metadata", "payment_intent_data[metadata]"]) {
    form.set(`${prefix}[tourId]`, tourId);
    form.set(`${prefix}[sponsorId]`, sponsorId);
    form.set(`${prefix}[plan]`, details.key);
  }
  form.set("payment_intent_data[description]", `${details.label} — ${tourName}`.slice(0, 500));
  form.set("success_url", successUrl);
  form.set("cancel_url", cancelUrl);
  form.set("expires_at", String(Math.floor(now / 1000) + SESSION_LIFETIME_SECONDS));
  /* payment_method_types is deliberately absent: Stripe then offers whatever is enabled in
     the Dashboard, so payment methods can be changed there without a deploy. */

  const response = await fetchImpl(`${STRIPE_API_BASE_URL}${CHECKOUT_SESSIONS_PATH}`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Stripe-Version": STRIPE_API_VERSION,
      ...(idempotencyKey ? {"Idempotency-Key": String(idempotencyKey).slice(0, 255)} : {}),
    },
    body: form.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch (error) {
    parsed = null;
  }
  if (!response.ok) {
    /* Stripe's 4xx bodies name the exact problem (bad key, missing permission, unknown
       parameter), which is what is needed when this fails. They never contain the key. */
    const detail = (parsed && parsed.error && parsed.error.message) || text.slice(0, 200);
    const error = new Error(`Stripe checkout failed (${response.status}): ${detail}`);
    error.status = response.status;
    throw error;
  }
  if (!parsed || !parsed.id || !parsed.url) {
    throw new Error("Stripe checkout response was missing id or url");
  }

  return {
    url: parsed.url,
    sessionId: parsed.id,
    expiresAt: Number(parsed.expires_at) || null,
    amountCents: details.amountCents,
    planKey: details.key,
    planLabel: details.label,
  };
}

/* Refund a PaymentIntent in full. `idempotencyKey` is required: a cancel that is retried, or
   a webhook that is redelivered, must never refund the same payment twice, and Stripe
   returns the original refund for a repeated key. No amount is sent, so Stripe refunds
   whatever was actually charged. */
async function createStripeRefund({apiKey, paymentIntentId, idempotencyKey, metadata = {}, fetchImpl = fetch, timeoutMs = 15000}) {
  if (!apiKey) throw new TypeError("Stripe API key is required");
  if (!/^pi_[A-Za-z0-9_]+$/.test(String(paymentIntentId || ""))) throw new TypeError("A Stripe PaymentIntent id is required");
  if (!idempotencyKey) throw new TypeError("A refund idempotency key is required");
  const form = new URLSearchParams();
  form.set("payment_intent", paymentIntentId);
  form.set("reason", "requested_by_customer");
  for (const [key, value] of Object.entries(metadata)) {
    if (value != null && value !== "") form.set(`metadata[${key}]`, String(value).slice(0, 500));
  }
  const response = await fetchImpl(`${STRIPE_API_BASE_URL}${REFUNDS_PATH}`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Stripe-Version": STRIPE_API_VERSION,
      "Idempotency-Key": String(idempotencyKey).slice(0, 255),
    },
    body: form.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch (error) {
    parsed = null;
  }
  if (!response.ok) {
    const detail = (parsed && parsed.error && parsed.error.message) || text.slice(0, 200);
    const error = new Error(`Stripe refund failed (${response.status}): ${detail}`);
    error.status = response.status;
    throw error;
  }
  if (!parsed || !parsed.id) throw new Error("Stripe refund response was missing an id");
  /* "failed" and "canceled" are returned with HTTP 200; they are not refunds. */
  if (["failed", "canceled"].includes(parsed.status)) {
    throw new Error(`Stripe refund ${parsed.id} was not issued (status ${parsed.status})`);
  }
  return {refundId: parsed.id, status: parsed.status || "pending", amountCents: Number.isFinite(parsed.amount) ? parsed.amount : null};
}

module.exports = {
  CHECKOUT_SESSIONS_PATH,
  REFUNDS_PATH,
  createStripeRefund,
  INTEGRATION_IDENTIFIER,
  SESSION_LIFETIME_SECONDS,
  STRIPE_API_BASE_URL,
  SPONSOR_PLANS,
  STRIPE_API_VERSION,
  createStripeCheckoutSession,
  parseStripeSignatureHeader,
  sessionRequiresFulfillment,
  sponsorPlanDetails,
  verifyStripeWebhook,
};
