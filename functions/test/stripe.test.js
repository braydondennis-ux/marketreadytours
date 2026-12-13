"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  STRIPE_API_VERSION,
  createStripeCheckoutSession,
  parseStripeSignatureHeader,
  sessionRequiresFulfillment,
  sponsorPlanDetails,
  verifyStripeWebhook,
} = require("../lib/stripe");

const SECRET = "whsec_test_value";
const sponsor = {id: "sp-1", name: "Acme Title", contactName: "Pat Lee", email: " Pat@Example.com "};
const tour = {id: "tour-1", name: "Sonoran Showcase", date: "2026-12-15"};

function signedHeader(rawBody, {secret = SECRET, atMs = Date.now(), tamper = false, extra = ""} = {}) {
  const t = Math.floor(atMs / 1000);
  const digest = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`, "utf8").digest("hex");
  // Flip to a DIFFERENT character; a fixed replacement is a no-op 1 run in 16.
  const tampered = digest.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
  return `t=${t},v1=${tamper ? tampered : digest}${extra}`;
}

function fakeFetch(status, body) {
  const calls = [];
  const impl = async (url, options) => {
    calls.push({url, options});
    return {ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body)};
  };
  return {impl, calls};
}

test("plan amounts are server-side and match the published tiers", () => {
  assert.equal(sponsorPlanDetails("full").amountCents, 19900);
  assert.equal(sponsorPlanDetails("half").amountCents, 9950);
  assert.equal(sponsorPlanDetails("SPLIT").amountCents, 4975);
  assert.throws(() => sponsorPlanDetails("free"), /Unsupported sponsorship payment plan/);
});

test("a checkout session is created with a server-side price and our own references", async () => {
  const {impl, calls} = fakeFetch(200, {
    id: "cs_test_abc123", url: "https://checkout.stripe.com/c/pay/cs_test_abc123", expires_at: 1900000000,
  });
  const session = await createStripeCheckoutSession({
    apiKey: "rk_test_x", plan: "half", sponsor, tour,
    successUrl: "https://example.com/ok", cancelUrl: "https://example.com/back",
    idempotencyKey: "checkout/abc", nowMs: 1_800_000_000_000, fetchImpl: impl,
  });

  assert.deepEqual(session, {
    url: "https://checkout.stripe.com/c/pay/cs_test_abc123", sessionId: "cs_test_abc123",
    expiresAt: 1900000000, amountCents: 9950, planKey: "half", planLabel: "Half (1/2) Sponsor",
  });

  const [{url, options}] = calls;
  assert.equal(url, "https://api.stripe.com/v1/checkout/sessions");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.Authorization, "Bearer rk_test_x");
  assert.equal(options.headers["Stripe-Version"], STRIPE_API_VERSION);
  assert.equal(options.headers["Idempotency-Key"], "checkout/abc");
  assert.equal(options.headers["Content-Type"], "application/x-www-form-urlencoded");

  const form = new URLSearchParams(options.body);
  assert.equal(form.get("mode"), "payment");
  assert.equal(form.get("line_items[0][quantity]"), "1");
  assert.equal(form.get("line_items[0][price_data][currency]"), "usd");
  assert.equal(form.get("line_items[0][price_data][unit_amount]"), "9950");
  assert.equal(form.get("line_items[0][price_data][product_data][name]"), "Half (1/2) Sponsor — Sonoran Showcase");
  assert.equal(form.get("customer_email"), "pat@example.com");
  assert.equal(form.get("client_reference_id"), "tour-1:sp-1");
  assert.equal(form.get("metadata[tourId]"), "tour-1");
  assert.equal(form.get("metadata[sponsorId]"), "sp-1");
  assert.equal(form.get("metadata[plan]"), "half");
  assert.equal(form.get("payment_intent_data[metadata][tourId]"), "tour-1");
  assert.equal(form.get("payment_intent_data[metadata][sponsorId]"), "sp-1");
  assert.equal(form.get("success_url"), "https://example.com/ok");
  assert.equal(form.get("cancel_url"), "https://example.com/back");
  // One hour from "now", inside Stripe's 30-minute-to-24-hour window.
  assert.equal(form.get("expires_at"), String(1_800_000_000 + 3600));
  // Dynamic payment methods: the dashboard decides, never the code.
  assert.equal([...form.keys()].some((key) => key.startsWith("payment_method_types")), false);
});

test("checkout refuses to start without a key, a valid email or a known plan", async () => {
  const {impl, calls} = fakeFetch(200, {});
  const base = {apiKey: "rk_test_x", plan: "full", sponsor, tour, successUrl: "https://a", cancelUrl: "https://b", fetchImpl: impl};
  await assert.rejects(createStripeCheckoutSession({...base, apiKey: ""}), /Stripe API key is required/);
  await assert.rejects(createStripeCheckoutSession({...base, sponsor: {...sponsor, email: "nope"}}), /valid sponsor email/);
  await assert.rejects(createStripeCheckoutSession({...base, plan: "free"}), /Unsupported sponsorship payment plan/);
  await assert.rejects(createStripeCheckoutSession({...base, successUrl: ""}), /success and cancel URLs/);
  assert.equal(calls.length, 0, "nothing may be sent to Stripe when validation fails");
});

test("Stripe's own error message is surfaced, and a malformed success is rejected", async () => {
  const failed = fakeFetch(400, {error: {message: "Invalid API Key provided", type: "invalid_request_error"}});
  await assert.rejects(
    createStripeCheckoutSession({apiKey: "rk_test_x", plan: "full", sponsor, tour, successUrl: "https://a", cancelUrl: "https://b", fetchImpl: failed.impl}),
    (error) => error.status === 400 && /Stripe checkout failed \(400\): Invalid API Key provided/.test(error.message),
  );
  const hollow = fakeFetch(200, {id: "cs_test_1"});
  await assert.rejects(
    createStripeCheckoutSession({apiKey: "rk_test_x", plan: "full", sponsor, tour, successUrl: "https://a", cancelUrl: "https://b", fetchImpl: hollow.impl}),
    /missing id or url/,
  );
});

test("signature header parsing tolerates unknown entries, order and multiple v1 values", () => {
  assert.deepEqual(parseStripeSignatureHeader("v0=old, t=123 ,v1=aa,future=x,v1=bb"), {timestamp: "123", signatures: ["aa", "bb"]});
  assert.deepEqual(parseStripeSignatureHeader(""), {timestamp: null, signatures: []});
});

test("a correctly signed webhook verifies, from a string or a Buffer", () => {
  const raw = JSON.stringify({id: "evt_1", type: "checkout.session.completed"});
  assert.equal(verifyStripeWebhook(raw, signedHeader(raw), SECRET), true);
  assert.equal(verifyStripeWebhook(Buffer.from(raw), signedHeader(raw), SECRET), true);
  // A rolled secret sends two v1 entries; one valid entry is enough.
  assert.equal(verifyStripeWebhook(raw, signedHeader(raw, {extra: ",v1=deadbeef"}), SECRET), true);
});

test("tampered, re-serialised, stale, wrong-secret and unsigned webhooks are rejected", () => {
  const raw = JSON.stringify({id: "evt_1", type: "checkout.session.completed"});
  assert.equal(verifyStripeWebhook(raw, signedHeader(raw, {tamper: true}), SECRET), false);
  assert.equal(verifyStripeWebhook(raw + " ", signedHeader(raw), SECRET), false);
  assert.equal(verifyStripeWebhook(raw, signedHeader(raw, {secret: "whsec_other"}), SECRET), false);
  assert.equal(verifyStripeWebhook(raw, signedHeader(raw, {atMs: Date.now() - 10 * 60 * 1000}), SECRET), false);
  assert.equal(verifyStripeWebhook(raw, "", SECRET), false);
  assert.equal(verifyStripeWebhook(raw, signedHeader(raw), ""), false);
  assert.equal(verifyStripeWebhook(raw, "t=notanumber,v1=aa", SECRET), false);
  // v0 alone is a legacy scheme and must never be accepted.
  const t = Math.floor(Date.now() / 1000);
  const digest = crypto.createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
  assert.equal(verifyStripeWebhook(raw, `t=${t},v0=${digest}`, SECRET), false);
});

test("only a session that has actually collected money is fulfilled", () => {
  const paid = {id: "cs_1", payment_status: "paid"};
  assert.equal(sessionRequiresFulfillment("checkout.session.completed", paid), true);
  assert.equal(sessionRequiresFulfillment("checkout.session.async_payment_succeeded", paid), true);
  assert.equal(sessionRequiresFulfillment("checkout.session.completed", {id: "cs_1", payment_status: "no_payment_required"}), true);
  // A delayed payment method completes the session before the money arrives.
  assert.equal(sessionRequiresFulfillment("checkout.session.completed", {id: "cs_1", payment_status: "unpaid"}), false);
  assert.equal(sessionRequiresFulfillment("checkout.session.completed", {id: "cs_1"}), false);
  assert.equal(sessionRequiresFulfillment("checkout.session.expired", paid), false);
  assert.equal(sessionRequiresFulfillment("charge.succeeded", paid), false);
  assert.equal(sessionRequiresFulfillment("checkout.session.completed", null), false);
});

test("a refund targets the payment in full and always carries an idempotency key", async () => {
  const {createStripeRefund} = require("../lib/stripe");
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url, init});
    return {ok: true, status: 200, text: async () => JSON.stringify({id: "re_1", status: "succeeded", amount: 4975})};
  };
  const refund = await createStripeRefund({apiKey: "rk_test_x", paymentIntentId: "pi_3Abc", idempotencyKey: "mrt-tour-cancel-refund/cs_1", metadata: {tourId: "tour"}, fetchImpl});
  assert.deepEqual(refund, {refundId: "re_1", status: "succeeded", amountCents: 4975});
  assert.equal(calls[0].url, "https://api.stripe.com/v1/refunds");
  assert.equal(calls[0].init.headers["Idempotency-Key"], "mrt-tour-cancel-refund/cs_1");
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get("payment_intent"), "pi_3Abc");
  assert.equal(body.get("amount"), null, "no amount: Stripe refunds what was actually charged");
  assert.equal(body.get("metadata[tourId]"), "tour");
  await assert.rejects(createStripeRefund({apiKey: "rk_test_x", paymentIntentId: "pi_3Abc", fetchImpl}), /idempotency key/);
  await assert.rejects(createStripeRefund({apiKey: "rk_test_x", paymentIntentId: "cs_notAPayment", idempotencyKey: "k", fetchImpl}), /PaymentIntent/);
});

test("a refund Stripe rejects or reports as failed is an error, never a success", async () => {
  const {createStripeRefund} = require("../lib/stripe");
  const reply = (ok, status, body) => async () => ({ok, status, text: async () => JSON.stringify(body)});
  const args = {apiKey: "rk_test_x", paymentIntentId: "pi_3Abc", idempotencyKey: "k"};
  await assert.rejects(createStripeRefund({...args, fetchImpl: reply(false, 403, {error: {message: "The provided key does not have the required permissions"}})}), /403.*required permissions/);
  await assert.rejects(createStripeRefund({...args, fetchImpl: reply(true, 200, {id: "re_2", status: "failed"})}), /not issued/);
  assert.equal((await createStripeRefund({...args, fetchImpl: reply(true, 200, {id: "re_3", status: "pending", amount: 100})})).status, "pending");
});

test("plan amounts are server-side and match the published tiers", () => {
  const {SPONSOR_PLANS, sponsorPlanDetails} = require("../lib/stripe");
  assert.equal(sponsorPlanDetails("full").amountCents, 19900);
  assert.equal(sponsorPlanDetails("half").amountCents, 9950);
  assert.equal(sponsorPlanDetails("split").amountCents, 4975);
  // Case-insensitive, but never invented.
  assert.equal(sponsorPlanDetails("FULL").key, "full");
  assert.throws(() => sponsorPlanDetails("free"), /Unsupported sponsorship payment plan/);
  assert.throws(() => sponsorPlanDetails(""), /Unsupported sponsorship payment plan/);
  assert.equal(Object.keys(SPONSOR_PLANS).length, 3);
});
