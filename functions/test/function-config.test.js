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
  for (const name of ["saveTour", "deleteTour", "approveListingRequest", "approveSponsorSignup", "markSponsorPaid", "cloverWebhook", "squareWebhook", "createSponsorInvoice"]) {
    assert.equal(functions[name].__endpoint.availableMemoryMb, 1024, name);
    assert.equal(functions[name].__endpoint.concurrency, 1, name);
  }
});
