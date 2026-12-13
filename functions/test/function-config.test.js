"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const functions = require("../index");

test("tour saves start without an email-provider secret", () => {
  assert.deepEqual(functions.saveTour.__endpoint.secretEnvironmentVariables, []);
  assert.ok(functions.saveTour.__endpoint.callableTrigger);
  assert.equal(functions.saveTour.__endpoint.availableMemoryMb, 1024);
  assert.equal(functions.saveTour.__endpoint.maxInstances, 20);
});

test("email-sending callables retain their provider secret", () => {
  for (const name of ["sendAdminEmail", "submitIntake", "submitRating", "approveListingRequest"]) {
    assert.ok(functions[name].__endpoint.secretEnvironmentVariables.some(secret => secret.key === "MRT_RESEND_API_KEY"), name);
  }
});

test("atomic writers have memory headroom and do not overlap requests in one instance", () => {
  for (const name of ["saveTour", "deleteTour", "approveListingRequest", "approveSponsorSignup", "markSponsorPaid", "stripeWebhook", "squareWebhook", "createSponsorInvoice"]) {
    assert.equal(functions[name].__endpoint.availableMemoryMb, 1024, name);
    assert.equal(functions[name].__endpoint.concurrency, 1, name);
  }
});

test("link-signing functions hold the signing key without losing the email key", () => {
  for (const name of ["launchCampaign", "optOut", "createSponsorPaymentLink"]) {
    const keys = functions[name].__endpoint.secretEnvironmentVariables.map(secret => secret.key);
    assert.deepEqual(keys, ["MRT_RESEND_API_KEY", "MRT_LINK_SIGNING_KEY"], name);
  }
});

test("sponsor checkout uses Stripe, and the Clover webhook is gone", () => {
  assert.equal(functions.cloverWebhook, undefined);
  const checkout = functions.createSponsorCheckout.__endpoint.secretEnvironmentVariables.map(secret => secret.key);
  assert.deepEqual(checkout, ["MRT_STRIPE_API_KEY", "MRT_LINK_SIGNING_KEY"]);
  const webhook = functions.stripeWebhook.__endpoint.secretEnvironmentVariables.map(secret => secret.key);
  // The API key is there to refund a payment that arrives after its tour was cancelled.
  assert.deepEqual(webhook, ["MRT_STRIPE_WEBHOOK_SECRET", "MRT_STRIPE_API_KEY"]);
  const cancel = functions.deleteTour.__endpoint.secretEnvironmentVariables.map(secret => secret.key);
  assert.deepEqual(cancel, ["MRT_RESEND_API_KEY", "MRT_STRIPE_API_KEY"]);
  assert.ok(functions.stripeWebhook.__endpoint.httpsTrigger);
});
