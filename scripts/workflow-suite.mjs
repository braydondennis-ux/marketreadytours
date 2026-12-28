#!/usr/bin/env node

import assert from "node:assert/strict";
import crypto from "node:crypto";
import {deleteApp, initializeApp} from "firebase/app";
import {
  connectAuthEmulator,
  getAuth,
  signInAnonymously,
  signInWithEmailAndPassword,
  signOut,
} from "firebase/auth";
import {
  connectDatabaseEmulator,
  get,
  getDatabase,
  ref,
} from "firebase/database";

const projectId = "mrt-local-audit";
const app = initializeApp({
  apiKey: "mrt-local-emulator-key",
  authDomain: `${projectId}.firebaseapp.com`,
  databaseURL: `http://127.0.0.1:9000?ns=${projectId}`,
  projectId,
  storageBucket: `${projectId}.appspot.com`,
});
const auth = getAuth(app);
const db = getDatabase(app);
connectAuthEmulator(auth, "http://127.0.0.1:9099", {disableWarnings: true});
connectDatabaseEmulator(db, "127.0.0.1", 9000);

const functionUrl = (name) =>
  `http://127.0.0.1:5001/${projectId}/us-central1/${name}`;
const requestId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

async function callable(name, data, expectedStatus = 200) {
  console.log(`  calling ${name}`);
  const token = await auth.currentUser.getIdToken();
  const response = await fetch(functionUrl(name), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({data}),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(
    response.status,
    expectedStatus,
    `${name} returned ${response.status}: ${await response.clone().text()}`,
  );
  const body = await response.json();
  if (expectedStatus !== 200) return body;
  assert.ok(body.result, `${name} did not return a callable result`);
  return body.result;
}

console.log("Signing in anonymously");
await signInAnonymously(auth);
await callable("deleteTour", {tourId: "tour-demo-1", expectedVersion: 1, requestId: requestId("anonymous-delete")}, 403);
await callable("verifyTourCode", {tourId: "tour-demo-1", code: "0000"}, 403);
const grant = await callable("verifyTourCode", {tourId: "tour-demo-1", code: "1234"});
assert.ok(grant.grantId);

const scores = {
  curbAppeal: 5,
  landscape: 4,
  cleanliness: 5,
  flooring: 4,
  paint: 5,
  showability: 5,
  price: 4,
  kitchen: 5,
  bedrooms: 4,
  windows: 5,
};
await callable("submitRating", {
  tourId: "tour-demo-1",
  listingId: "listing-1",
  grantId: grant.grantId,
  rating: {...scores, suggestions: "Looks ready", pricedRight: true, raterName: "Emulator"},
  requestId: requestId("rating"),
});
await callable("submitRating", {
  tourId: "tour-demo-1",
  listingId: "listing-1",
  grantId: grant.grantId,
  rating: {...scores, curbAppeal: 4, suggestions: "Second save", pricedRight: true},
  requestId: requestId("rating"),
});
const aggregate = (await get(ref(db, "mrt_ratings_public/tour-demo-1/listing-1"))).val();
assert.equal(aggregate.count, 1, "one authenticated user must not inflate rating count");
assert.equal(aggregate.averages.curbAppeal, 4);
await callable("sendAdminEmail", {reportType: "listing-summary", tourId: "tour-demo-1",
  listingId: "listing-1", requestId: requestId("anonymous-report")}, 403);

const listingIntake = await callable("submitIntake", {
  type: "listing",
  payload: {
    name: "Listing Agent",
    email: "listing@example.com",
    agentName: "Listing Agent",
    agentEmail: "listing@example.com",
    tourId: "tour-demo-1",
    tourName: "Demo North Tour",
    address: "300 Workflow Way",
    city: "Phoenix, AZ",
    beds: 3,
    baths: 2,
    sqft: 1900,
    dom: 4,
    price: 525000,
    photos: [],
  },
  requestId: requestId("listing-intake"),
});
const sponsorIntake = await callable("submitIntake", {
  type: "sponsor",
  payload: {
    name: "Workflow Sponsor",
    email: "sponsor@example.com",
    contactName: "Sponsor Person",
    tourId: "tour-demo-1",
    paymentPlan: "half",
  },
  requestId: requestId("sponsor-intake"),
});

await signOut(auth);
await signInWithEmailAndPassword(auth, "super@example.com", "test1234");
await auth.currentUser.getIdToken(true);

const evaluationReportRequest = {reportType: "listing-summary", tourId: "tour-demo-1",
  listingId: "listing-1", requestId: requestId("evaluation-report"),
  // Caller-supplied content/recipient must not replace the saved listing and evaluations.
  to: "not-an-email", html: "<script>bad</script>", ratings: []};
const evaluationReport = await callable("sendAdminEmail", evaluationReportRequest);
assert.equal(evaluationReport.evaluationCount, 1);
assert.equal(evaluationReport.mocked, true);
assert.deepEqual(await callable("sendAdminEmail", evaluationReportRequest), evaluationReport);
await callable("sendAdminEmail", {...evaluationReportRequest, listingId: "missing", requestId: requestId("missing-report")}, 404);
await callable("sendAdminEmail", {...evaluationReportRequest, reportType: "unknown", requestId: requestId("invalid-report")}, 400);
const emptyReport = await callable("sendAdminEmail", {...evaluationReportRequest,
  listingId: "listing-2", requestId: requestId("empty-report")});
assert.equal(emptyReport.skipped, true, "a property without evaluations must not send an empty report");
const sellerReport = await callable("sendAdminEmail", {...evaluationReportRequest,
  reportType: "seller-report", requestId: requestId("seller-report")});
assert.equal(sellerReport.evaluationCount, 1);
assert.equal(sellerReport.mocked, true);

await callable("approveListingRequest", {
  listingRequestId: listingIntake.id,
  requestId: requestId("approve-listing"),
});
assert.equal(
  (await get(ref(db, `mrt_listing_requests/${listingIntake.id}/status`))).val(),
  "approved",
);

const sponsorApproval = await callable("approveSponsorSignup", {
  signupId: sponsorIntake.id,
  requestId: requestId("approve-sponsor"),
});
const beforePayment = (await get(ref(db, "mrt_tours_public/tour-demo-1/sponsors"))).val() || [];
assert.equal(
  Object.values(beforePayment).some((sponsor) => sponsor.id === sponsorApproval.sponsorId),
  false,
  "unpaid sponsor leaked into the public projection",
);

await callable("markSponsorPaid", {
  tourId: "tour-demo-1",
  sponsorId: sponsorApproval.sponsorId,
  paid: true,
  requestId: requestId("manual-paid"),
});
const afterManualPayment =
  (await get(ref(db, "mrt_tours_public/tour-demo-1/sponsors"))).val() || [];
assert.equal(
  Object.values(afterManualPayment).some((sponsor) => sponsor.id === sponsorApproval.sponsorId),
  true,
  "manual payment did not publish the sponsor",
);
const manualPrivateTour = (await get(ref(db, "mrt_tours_private/tour-demo-1"))).val();
assert.equal(
  manualPrivateTour.sponsors.find((sponsor) => sponsor.id === sponsorApproval.sponsorId).paymentMethod,
  "manual",
);

// Paid sponsorships must survive direct callable attempts to delete their tour or remove them.
await callable("deleteTour", {tourId: "tour-demo-1", expectedVersion: manualPrivateTour.version,
  requestId: requestId("paid-tour-delete")}, 400);
await callable("saveTour", {tour: {...manualPrivateTour, sponsors: []},
  expectedVersion: manualPrivateTour.version, requestId: requestId("paid-sponsor-remove")}, 400);
await callable("markSponsorPaid", {tourId: "tour-demo-1", sponsorId: sponsorApproval.sponsorId,
  paid: false, requestId: requestId("unpaid-without-review")}, 400);
assert.deepEqual((await get(ref(db, "mrt_tours_private/tour-demo-1"))).val(), manualPrivateTour,
  "blocked sponsor changes must not mutate the saved tour");

await callable("markSponsorPaid", {
  tourId: "tour-demo-1",
  sponsorId: sponsorApproval.sponsorId,
  paid: false,
  resolutionNote: "Emulator-only incorrect manual payment flag corrected; no real money was collected.",
  acknowledgeNoRefund: true,
  requestId: requestId("manual-unpaid"),
});
const reviewResponse = await fetch("http://127.0.0.1:9000/mrt_sponsor_payment_reviews.json?ns=mrt-local-audit", {headers: {Authorization: "Bearer owner"}});
assert.equal(reviewResponse.status, 200);
const paymentReviews = Object.values(await reviewResponse.json());
assert.equal(paymentReviews.length, 1);
assert.equal(paymentReviews[0].sponsorId, sponsorApproval.sponsorId);
assert.equal(paymentReviews[0].previousPayment.paid, true);
assert.equal(paymentReviews[0].acknowledgedNoRefund, true);
assert.ok(paymentReviews[0].reviewedBy);
const afterManualUnpayment =
  (await get(ref(db, "mrt_tours_public/tour-demo-1/sponsors"))).val() || [];
assert.equal(
  Object.values(afterManualUnpayment).some((sponsor) => sponsor.id === sponsorApproval.sponsorId),
  false,
  "manually unpaid sponsor remained public",
);

const invoice = await callable("createSponsorInvoice", {
  signupId: sponsorIntake.id,
  requestId: requestId("invoice"),
});
assert.equal(invoice.mocked, true);
assert.equal(invoice.amountCents, 9950);
assert.equal(invoice.paymentUrl, "");

async function sendSquareInvoiceEvent(type, status, targetInvoiceId = invoice.invoiceId) {
  const event = {
    event_id: crypto.randomUUID(),
    type,
    data: {
      type: "invoice",
      id: targetInvoiceId,
      object: {invoice: {id: targetInvoiceId, status}},
    },
  };
  const rawEvent = JSON.stringify(event);
  const notificationUrl = functionUrl("squareWebhook");
  const squareSignature = crypto
    .createHmac("sha256", "mrt-workflow-square-secret")
    .update(notificationUrl + rawEvent)
    .digest("base64");
  const response = await fetch(notificationUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-square-hmacsha256-signature": squareSignature,
    },
    body: rawEvent,
  });
  assert.equal(response.status, 204, await response.text());
}

await sendSquareInvoiceEvent("invoice.payment_made", "PARTIALLY_PAID");
const afterPartialPayment =
  (await get(ref(db, "mrt_tours_public/tour-demo-1/sponsors"))).val() || [];
assert.equal(
  Object.values(afterPartialPayment).some((sponsor) => sponsor.id === sponsorApproval.sponsorId),
  false,
  "partially paid sponsor leaked into the public projection",
);

let privateTour = (await get(ref(db, "mrt_tours_private/tour-demo-1"))).val();
privateTour.campaignContacts = [{
  id: "contact-1",
  email: "campaign@example.com",
  firstName: "Campaign",
  address: "400 Sequence St",
  status: "pending",
}];
const saved = await callable("saveTour", {
  tour: privateTour,
  expectedVersion: privateTour.version,
  requestId: requestId("save-tour"),
});
assert.equal(saved.version, privateTour.version + 1);

const campaign = await callable("launchCampaign", {
  tourId: "tour-demo-1",
  contactIds: ["contact-1"],
  templates: [{
    subject: "Workflow invite",
    body: '<a href="http://127.0.0.1:8080/?token={{mrt_opt_out_token}}#/not-interested">Opt out</a>',
  }],
  requestId: requestId("campaign"),
});
assert.equal(campaign.mocked, true);
assert.equal(campaign.contactCount, 1);

const optOutPayload = {
  tourId: "tour-demo-1",
  email: "campaign@example.com",
  exp: Date.now() + 60_000,
};
const encoded = Buffer.from(JSON.stringify(optOutPayload)).toString("base64url");
const signature = crypto
  .createHmac("sha256", "mrt-workflow-signing-secret")
  .update(encoded)
  .digest("hex");
await callable("optOut", {token: `${encoded}.${signature}`});
// The retired legacy value may only opt out someone actually invited to that tour; a stranger gets the same reply but nothing is written.
const strangerOptOut = Buffer.from(JSON.stringify({...optOutPayload, email: "never-invited@example.com"})).toString("base64url");
await callable("optOut", {token: `${strangerOptOut}.${crypto.createHmac("sha256", "mrt-workflow-signing-secret").update(strangerOptOut).digest("hex")}`});
{
  const suppressions = (await (await fetch("http://127.0.0.1:9000/mrt_suppressions.json?ns=mrt-local-audit", {headers: {Authorization: "Bearer owner"}})).json()) || {};
  assert.equal(Object.values(suppressions).some(entry => entry.email === "never-invited@example.com"), false, "a stranger must not be suppressed by a legacy link");
  assert.equal(Object.values(suppressions).some(entry => entry.email === "campaign@example.com"), true, "the invited contact's legacy opt-out must still work");
}
const farFuture = Buffer.from(JSON.stringify({...optOutPayload, exp: Date.UTC(2030, 0, 1)})).toString("base64url");
await callable("optOut", {token: `${farFuture}.${crypto.createHmac("sha256", "mrt-workflow-signing-secret").update(farFuture).digest("hex")}`}, 403);

await sendSquareInvoiceEvent("invoice.payment_made", "PAID");

const afterPayment = (await get(ref(db, "mrt_tours_public/tour-demo-1/sponsors"))).val() || [];
assert.equal(
  Object.values(afterPayment).some((sponsor) => sponsor.id === sponsorApproval.sponsorId),
  true,
  "verified payment did not publish the sponsor",
);

await sendSquareInvoiceEvent("invoice.refunded", "REFUNDED");
const afterRefund = (await get(ref(db, "mrt_tours_public/tour-demo-1/sponsors"))).val() || [];
assert.equal(
  Object.values(afterRefund).some((sponsor) => sponsor.id === sponsorApproval.sponsorId),
  false,
  "refunded sponsor remained in the public projection",
);

/* Reminders. Every listing on the tour must own exactly one reminder per offset, no matter
   whether it was typed into the editor or approved from a listing request — two rows for one
   listing means that agent is emailed twice. This is asserted against real callables because
   the duplicate that prompted it came from two code paths minting different ids for the same
   listing, which no single-module unit test would have caught. */
const reminderRows = Object.values((await get(ref(db, "mrt_reminders"))).val() || {});
const tourListings = (await get(ref(db, "mrt_tours_private/tour-demo-1/listings"))).val() || [];
const withAgents = Object.values(tourListings).filter((l) => l && l.agentEmail);

assert.ok(withAgents.length > 0, "the demo tour should have listings with agent emails");
assert.equal(
  reminderRows.length,
  withAgents.length * 2,
  `expected 2 reminders per listing (${withAgents.length * 2}), found ${reminderRows.length}`,
);

const seen = new Set();
for (const row of reminderRows) {
  const key = `${row.listingId}:${row.hoursAhead}`;
  assert.equal(seen.has(key), false, `duplicate reminder for ${key} — this agent would be emailed twice`);
  seen.add(key);
  assert.equal(row.tourId, "tour-demo-1");
  assert.ok([24, 48].includes(row.hoursAhead), "unexpected reminder offset");
  assert.ok(row.sendAt < row.expiresAt, "a reminder must be scheduled before the tour starts");
  assert.ok(row.agentEmail, "a reminder with no recipient should never have been created");
}

/* RTDB removes empty arrays. Reloading a new tour therefore omits sponsors entirely;
   adding its first listing must still commit, including for a regular admin. */
await signOut(auth);
await signInWithEmailAndPassword(auth, "admin@example.com", "test1234");
const firstListingTourId = "tour-first-listing";
await callable("saveTour", {
  tour: {id: firstListingTourId, name: "First Listing Regression", date: "2027-01-15", time: "9:00 AM", listings: [], sponsors: []},
  expectedVersion: 0,
  requestId: requestId("empty-tour"),
});
const reloadedEmptyTour = (await get(ref(db, `mrt_tours_private/${firstListingTourId}`))).val();
assert.equal(Object.hasOwn(reloadedEmptyTour, "sponsors"), false, "RTDB must reproduce the omitted sponsor field");
const firstListing = {id: "first-listing", address: "1 Regression Way", city: "Phoenix, AZ 85012"};
const firstListingSaved = await callable("saveTour", {
  tour: {...reloadedEmptyTour, listings: [firstListing]},
  expectedVersion: reloadedEmptyTour.version,
  requestId: requestId("first-listing-save"),
});
assert.equal(firstListingSaved.version, 2);
for (const root of ["mrt_tours_private", "mrt_tours_public"]) {
  const persisted = (await get(ref(db, `${root}/${firstListingTourId}`))).val();
  assert.equal(persisted.version, 2);
  assert.equal(persisted.listings[0].address, firstListing.address, `${root} must persist the first listing`);
}
await callable("deleteTour", {tourId: firstListingTourId, expectedVersion: 2, requestId: requestId("first-listing-cleanup")});
await signOut(auth);
await signInWithEmailAndPassword(auth, "super@example.com", "test1234");

/* Deleting a tour must take its reminders out of the queue, or the worker mails every agent
   about a tour that no longer exists. */
const deletableTour = {
  id: "tour-reminder-cleanup",
  name: "Cleanup Tour",
  date: "2027-01-15",
  time: "9:00 AM",
  listings: [{id: "cleanup-1", address: "1 Cleanup Way", agent: "A", agentEmail: "cleanup@example.com"}],
  sponsors: [],
};
await callable("saveTour", {tour: deletableTour, expectedVersion: 0, requestId: requestId("cleanup-save")});
const afterCleanupSave = Object.values((await get(ref(db, "mrt_reminders"))).val() || {})
  .filter((r) => r.tourId === "tour-reminder-cleanup");
assert.equal(afterCleanupSave.length, 2, "saving a hand-built tour must create its reminders");
assert.equal(afterCleanupSave.every((r) => r.status === "pending"), true);

// A regular admin can delete a tour created by a super-admin, but stale edits still fail.
await signOut(auth);
await signInWithEmailAndPassword(auth, "admin@example.com", "test1234");
await callable("deleteTour", {tourId: "tour-reminder-cleanup", expectedVersion: 0, requestId: requestId("stale-delete")}, 409);
assert.ok((await get(ref(db, "mrt_tours_private/tour-reminder-cleanup"))).exists(), "stale delete must preserve the tour");
const deleteRequest = {tourId: "tour-reminder-cleanup", expectedVersion: 1, requestId: requestId("cleanup-delete")};
const deleted = await callable("deleteTour", deleteRequest);
assert.equal(deleted.deleted, true, "regular admins must be allowed to delete tours");
assert.deepEqual(await callable("deleteTour", deleteRequest), deleted, "retrying the same deletion must be idempotent");
assert.equal((await get(ref(db, 'mrt_tours_private/tour-reminder-cleanup/cancelled'))).val(), true);
assert.equal((await get(ref(db, 'mrt_tours_public/tour-reminder-cleanup'))).exists(), false);
const afterCleanupDelete = Object.values((await get(ref(db, "mrt_reminders"))).val() || {})
  .filter((r) => r.tourId === "tour-reminder-cleanup");
assert.equal(afterCleanupDelete.length, 2, "records are kept for the audit trail");
assert.equal(
  afterCleanupDelete.every((r) => r.status === "cancelled"),
  true,
  "deleting a tour must cancel its reminders, not leave them to fire",
);

await signOut(auth);
await signInWithEmailAndPassword(auth, "super@example.com", "test1234");
await callable("saveTour", {tour: {...deletableTour, id: "tour-super-delete", listings: []}, expectedVersion: 0, requestId: requestId("super-delete-save")});
const superDeleted = await callable("deleteTour", {tourId: "tour-super-delete", expectedVersion: 1, requestId: requestId("super-delete")});
assert.equal(superDeleted.deleted, true, "super-admins must retain deletion access");

const cancellationTour = await callable("saveTour", {tour:{...deletableTour,id:"tour-cancel-paid",sponsors:[{id:"cancel-sp",name:"Paid Sponsor",paymentPlan:"split"}]},expectedVersion:0,requestId:requestId("cancel-create")});
await callable("markSponsorPaid",{tourId:"tour-cancel-paid",sponsorId:"cancel-sp",paid:true,requestId:requestId("cancel-paid")});
let preview = await callable("deleteTour",{action:"preview",tourId:"tour-cancel-paid"});
assert.equal(preview.tasks.length,1);
assert.equal(preview.tasks[0].amountCents,null,"manual amounts must not be guessed from the plan");
await callable("deleteTour",{tourId:"tour-cancel-paid",expectedVersion:preview.version,previewKey:preview.previewKey,requestId:requestId("no-ack")},400);
await fetch('http://127.0.0.1:9000/mrt_sponsor_payments/before-session.json?ns=mrt-local-audit',{method:'PUT',headers:{Authorization:'Bearer owner','Content-Type':'application/json'},body:JSON.stringify({tourId:'tour-cancel-paid',sponsorId:'cancel-sp',status:'paid',amountCents:4975,checkoutSessionId:'before-session',cloverPaymentId:'before-payment'})});
await callable('deleteTour',{action:'cancel',tourId:'tour-cancel-paid',expectedVersion:preview.version,previewKey:preview.previewKey,acknowledgeRefunds:true,requestId:requestId('stale-payment-preview')},400);
preview=await callable('deleteTour',{action:'preview',tourId:'tour-cancel-paid'});
const cancelRequest={action:"cancel",tourId:"tour-cancel-paid",expectedVersion:preview.version,previewKey:preview.previewKey,acknowledgeRefunds:true,requestId:requestId("ack-cancel"),email:"wrong@example.com"};
const cancelled=await callable("deleteTour",cancelRequest);
assert.deepEqual(await callable("deleteTour",cancelRequest),cancelled);
assert.equal(cancelled.tour.cancelled,true);
const encodedPay=Buffer.from(JSON.stringify({t:'tour-cancel-paid',s:'cancel-sp',p:'split',exp:Date.now()+60000})).toString('base64url');
const closedPayToken=encodedPay+'.'+crypto.createHmac('sha256','mrt-workflow-link-signing-key-0123456789abcdef').update(encodedPay).digest('hex');
await callable('createSponsorCheckout',{token:closedPayToken},404);
// A pay link signed with the retired legacy value must be refused outright (403, not 404).
await callable('createSponsorCheckout',{token:encodedPay+'.'+crypto.createHmac('sha256','mrt-workflow-signing-secret').update(encodedPay).digest('hex')},403);

assert.equal(cancelled.tour.cancellation.notificationEmail,"super@example.com","recipient must come from Auth");
assert.equal((await get(ref(db,"mrt_tours_public/tour-cancel-paid"))).exists(),false);
await callable("saveTour",{tour:{...cancelled.tour,cancelled:false},expectedVersion:cancelled.tour.version,requestId:requestId("restore-cancelled")},400);
await callable("verifyTourCode",{tourId:"tour-cancel-paid",code:"1234"},403);
await callable("markSponsorPaid",{tourId:"tour-cancel-paid",sponsorId:"cancel-sp",paid:true,requestId:requestId("pay-cancelled")},404);
await callable("deleteTour",{action:"resolve",tourId:"tour-cancel-paid",taskId:preview.tasks[0].id,resolutionNote:"Refund completed, test reference REF-123",requestId:requestId("resolve-cancel")});
const resolved=await callable("deleteTour",{action:"preview",tourId:"tour-cancel-paid"});
assert.equal(resolved.tasks[0].status,"resolved");
assert.equal(resolved.tasks[0].resolutionNote,"Refund completed, test reference REF-123");
const notice=await fetch("http://127.0.0.1:9000/mrt_email_outbox/cancellation_tour-cancel-paid.json?ns=mrt-local-audit",{headers:{Authorization:"Bearer owner"}}).then(r=>r.json());
assert.equal(notice.message.to,"super@example.com");
assert.match(notice.message.text,/No refund has been issued/);
assert.match(notice.message.text,/Paid Sponsor/);
assert.equal(notice.status,"pending");

// Stripe is the live payment path. Only a correctly signed event may record anything, an
// unpaid "completed" event (a delayed payment method) must not mark a sponsor paid, and a
// redelivered or second success event must not create a second task.
const stripeSession='cs_test_workflowLate1';
await fetch('http://127.0.0.1:9000/mrt_sponsor_payments/'+stripeSession+'.json?ns=mrt-local-audit',{method:'PUT',headers:{Authorization:'Bearer owner','Content-Type':'application/json'},body:JSON.stringify({tourId:'tour-cancel-paid',sponsorId:'cancel-sp',status:'pending',provider:'stripe',amountCents:4975,checkoutSessionId:stripeSession})});
const sendStripe=async(eventId,type,object,{secret='mrt-workflow-stripe-secret',signed=true}={})=>{
 const body=JSON.stringify({id:eventId,type,data:{object}}), at=Math.floor(Date.now()/1000);
 const v1=crypto.createHmac('sha256',secret).update(at+'.'+body).digest('hex');
 return fetch(functionUrl('stripeWebhook'),{method:'POST',headers:{'Content-Type':'application/json',...(signed?{'Stripe-Signature':`t=${at},v1=${v1}`}:{})},body});
};
const stripePaid={id:stripeSession,payment_status:'paid',payment_intent:'pi_3WorkflowLate',amount_total:4975};
const stripeRecord=()=>fetch('http://127.0.0.1:9000/mrt_sponsor_payments/'+stripeSession+'.json?ns=mrt-local-audit',{headers:{Authorization:'Bearer owner'}}).then(r=>r.json());
assert.equal((await sendStripe('evt_unsigned','checkout.session.completed',stripePaid,{signed:false})).status,400);
assert.equal((await sendStripe('evt_forged','checkout.session.completed',stripePaid,{secret:'wrong-secret'})).status,400);
assert.equal((await stripeRecord()).status,'pending','unsigned or forged events must record nothing');
assert.equal((await sendStripe('evt_unpaid','checkout.session.completed',{...stripePaid,payment_status:'unpaid'})).status,200);
assert.equal((await stripeRecord()).status,'pending','a completed-but-unpaid session is not a payment');
assert.equal((await sendStripe('evt_foreign','checkout.session.completed',{...stripePaid,id:'cs_test_someOtherProduct'})).status,200,'sessions from other products are acknowledged');
for(const eventId of ['evt_paid','evt_paid','evt_async']) {
 const result=await sendStripe(eventId,eventId==='evt_async'?'checkout.session.async_payment_succeeded':'checkout.session.completed',stripePaid);
 assert.equal(result.status,200,await result.text());
}
const stripeStored=await stripeRecord();
assert.equal(stripeStored.status,'paid');assert.equal(stripeStored.stripePaymentIntentId,'pi_3WorkflowLate');assert.equal(stripeStored.amountTotalCents,4975);assert.equal(stripeStored.needsReview,undefined);
assert.equal((await sendStripe('evt_expired','checkout.session.expired',{id:stripeSession,payment_status:'unpaid'})).status,200);
assert.equal((await stripeRecord()).status,'paid','a paid record is never downgraded');
const stripePreview=await callable('deleteTour',{action:'preview',tourId:'tour-cancel-paid'});
const stripeTasks=stripePreview.tasks.filter(t=>t.paymentId==='pi_3WorkflowLate');
assert.equal(stripeTasks.length,1);assert.equal(stripeTasks[0].provider,'stripe');assert.equal(stripeTasks[0].paymentUrl,'https://dashboard.stripe.com/payments/pi_3WorkflowLate');
assert.equal((await get(ref(db,'mrt_tours_public/tour-cancel-paid'))).exists(),false);
const stripeNotice=await fetch('http://127.0.0.1:9000/mrt_email_outbox/cancelled_payment_'+stripeSession+'.json?ns=mrt-local-audit',{headers:{Authorization:'Bearer owner'}}).then(r=>r.json());
assert.equal(stripeNotice.message.to,'super@example.com');assert.match(stripeNotice.message.text,/pi_3WorkflowLate/);
// A charged total that differs from the plan is recorded as paid but flagged for a person.
const stripeOdd='cs_test_workflowOdd1';
await fetch('http://127.0.0.1:9000/mrt_sponsor_payments/'+stripeOdd+'.json?ns=mrt-local-audit',{method:'PUT',headers:{Authorization:'Bearer owner','Content-Type':'application/json'},body:JSON.stringify({tourId:'tour-cancel-paid',sponsorId:'cancel-sp',status:'pending',provider:'stripe',amountCents:4975,checkoutSessionId:stripeOdd})});
assert.equal((await sendStripe('evt_odd','checkout.session.completed',{id:stripeOdd,payment_status:'paid',payment_intent:'pi_3WorkflowOdd',amount_total:100})).status,200);
const oddStored=await fetch('http://127.0.0.1:9000/mrt_sponsor_payments/'+stripeOdd+'.json?ns=mrt-local-audit',{headers:{Authorization:'Bearer owner'}}).then(r=>r.json());
assert.equal(oddStored.status,'paid');assert.equal(oddStored.needsReview,true);

// Automatic Stripe refunds. A payment that lands after cancellation is refunded at once and
// its task closes itself; redelivered events must not refund twice.
const lateTask=(await callable('deleteTour',{action:'preview',tourId:'tour-cancel-paid'})).tasks.find(t=>t.paymentId==='pi_3WorkflowLate');
assert.equal(lateTask.status,'resolved');assert.equal(lateTask.refundId,'re_emulated_pi_3WorkflowLate');assert.equal(lateTask.resolvedBy,'stripe-automatic');
assert.match(lateTask.resolutionNote,/Refunded automatically through Stripe of \$49\.75/);
const lateRefunded=await stripeRecord();
assert.equal(lateRefunded.status,'paid');assert.equal(lateRefunded.stripeRefundId,'re_emulated_pi_3WorkflowLate');assert.equal(lateRefunded.refundedCents,4975);
// A payment flagged for review is never refunded without a person.
const oddTask=(await callable('deleteTour',{action:'preview',tourId:'tour-cancel-paid'})).tasks.find(t=>t.paymentId==='pi_3WorkflowOdd');
assert.equal(oddTask.status,'pending');assert.equal(oddTask.autoRefund,undefined);assert.equal(oddTask.refundId,undefined);
// Cancelling a live tour refunds its Stripe-paid sponsor; a refund Stripe rejects stays pending
// with the reason, for manual handling.
const putPending=(id,tourId,sponsorId)=>fetch('http://127.0.0.1:9000/mrt_sponsor_payments/'+id+'.json?ns=mrt-local-audit',{method:'PUT',headers:{Authorization:'Bearer owner','Content-Type':'application/json'},body:JSON.stringify({tourId,sponsorId,status:'pending',provider:'stripe',amountCents:4975,checkoutSessionId:id})});
await callable("saveTour",{tour:{...deletableTour,id:"tour-auto-refund",sponsors:[{id:"ok-sp",name:"Refundable Sponsor",paymentPlan:"split"},{id:"bad-sp",name:"Unrefundable Sponsor",paymentPlan:"split"}]},expectedVersion:0,requestId:requestId("auto-refund-create")});
await putPending('cs_test_autoOk','tour-auto-refund','ok-sp');await putPending('cs_test_autoBad','tour-auto-refund','bad-sp');
assert.equal((await sendStripe('evt_auto_ok','checkout.session.completed',{id:'cs_test_autoOk',payment_status:'paid',payment_intent:'pi_3AutoOk',amount_total:4975})).status,200);
assert.equal((await sendStripe('evt_auto_bad','checkout.session.completed',{id:'cs_test_autoBad',payment_status:'paid',payment_intent:'pi_3RefundFails',amount_total:4975})).status,200);
const autoPreview=await callable('deleteTour',{action:'preview',tourId:'tour-auto-refund'});
assert.equal(autoPreview.tasks.length,2);assert.ok(autoPreview.tasks.every(t=>t.autoRefund===true&&t.status==='pending'),'nothing is refunded before the tour is cancelled');
const autoRequest={action:'cancel',tourId:'tour-auto-refund',expectedVersion:autoPreview.version,previewKey:autoPreview.previewKey,acknowledgeRefunds:true,requestId:requestId('auto-refund-cancel')};
await callable('deleteTour',{...autoRequest,acknowledgeRefunds:false,requestId:requestId('auto-refund-noack')},400);
const autoCancelled=await callable('deleteTour',autoRequest);
const autoTasks=autoCancelled.tour.cancellation.refundTasks;
assert.equal(autoTasks.payment_cs_test_autoOk.status,'resolved');assert.equal(autoTasks.payment_cs_test_autoOk.refundId,'re_emulated_pi_3AutoOk');
assert.equal(autoTasks.payment_cs_test_autoBad.status,'pending');assert.match(autoTasks.payment_cs_test_autoBad.autoRefundError,/emulated failure/);assert.equal(autoTasks.payment_cs_test_autoBad.refundId,undefined);
assert.deepEqual(await callable('deleteTour',autoRequest),autoCancelled,'a retried cancel returns the same result');
const autoNotice=await fetch('http://127.0.0.1:9000/mrt_email_outbox/cancellation_tour-auto-refund.json?ns=mrt-local-audit',{headers:{Authorization:'Bearer owner'}}).then(r=>r.json());
assert.match(autoNotice.message.text,/refunded automatically in full/);
// Retrying leaves the issued refund alone and tries the failed one again.
assert.deepEqual(await callable('deleteTour',{action:'retryRefunds',tourId:'tour-auto-refund'}),{ok:true});
const retried=(await callable('deleteTour',{action:'preview',tourId:'tour-auto-refund'})).tasks;
assert.equal(retried.find(t=>t.id==='payment_cs_test_autoOk').refundId,'re_emulated_pi_3AutoOk');
assert.equal(retried.find(t=>t.id==='payment_cs_test_autoBad').status,'pending');
// The failed one can still be closed by hand.
await callable('deleteTour',{action:'resolve',tourId:'tour-auto-refund',taskId:'payment_cs_test_autoBad',resolutionNote:'Refunded by hand in Stripe',requestId:requestId('auto-refund-manual')});

// An old Square invoice must also retain payment follow-up after cancellation.
await fetch('http://127.0.0.1:9000/mrt_invoices/late-square.json?ns=mrt-local-audit',{method:'PUT',headers:{Authorization:'Bearer owner','Content-Type':'application/json'},body:JSON.stringify({tourId:'tour-cancel-paid',signupId:'late-square-signup',status:'pending',amountCents:9950})});
await sendSquareInvoiceEvent('invoice.payment_made','PAID','late-square');
const squarePreview=await callable('deleteTour',{action:'preview',tourId:'tour-cancel-paid'});
assert.equal(squarePreview.tasks.find(t=>t.paymentId==='late-square').amountCents,9950);
assert.equal((await get(ref(db,'mrt_tours_public/tour-cancel-paid'))).exists(),false);

// Writers of one tour take turns, and never touch another tour's records.
const adminRead=path=>fetch('http://127.0.0.1:9000/'+path+'.json?ns=mrt-local-audit',{headers:{Authorization:'Bearer owner'}}).then(r=>r.json());
const settled=(name,data)=>callable(name,data).then(value=>({ok:true,value}),error=>({ok:false,error}));
const bystander=await adminRead('mrt_tours_private/tour-demo-1');
assert.ok(bystander);
for(let round=0;round<4;round++) {
 // A payment and a cancellation arriving together: whichever wins, the money is accounted for.
 const id='tour-race-'+round,session='cs_test_race'+round,intent='pi_3Race'+round;
 const tour=(await callable('saveTour',{tour:{...deletableTour,id,sponsors:[{id:'race-sp',name:'Race Sponsor',paymentPlan:'split'}]},expectedVersion:0,requestId:requestId('race-create')})).tour;
 await putPending(session,id,'race-sp');
 const before=await callable('deleteTour',{action:'preview',tourId:id});
 const cancel=()=>settled('deleteTour',{action:'cancel',tourId:id,expectedVersion:tour.version,previewKey:before.previewKey,acknowledgeRefunds:true,requestId:requestId('race-cancel')});
 const pay=()=>sendStripe('evt_race'+round,'checkout.session.completed',{id:session,payment_status:'paid',payment_intent:intent,amount_total:4975});
 const [first,second]=await Promise.all(round%2?[cancel(),pay()]:[pay(),cancel()]);
 const [cancelled,paid]=round%2?[first,second]:[second,first];
 assert.equal(paid.status,200);
 const stored=await adminRead('mrt_tours_private/'+id);
 assert.equal((await adminRead('mrt_sponsor_payments/'+session)).status,'paid');
 if(cancelled.ok) {
  assert.equal(stored.cancelled,true);
  assert.equal(stored.cancellation.refundTasks['payment_'+session].refundId,'re_emulated_'+intent,'a payment that loses the race is refunded');
  assert.equal(await adminRead('mrt_tours_public/'+id),null);
 } else {
  assert.match(cancelled.error.message,/tour changed/i);
  assert.equal(stored.cancelled,undefined);assert.equal(stored.sponsors[0].paid,true);
  assert.equal((await adminRead('mrt_tours_public/'+id)).id,id);
 }
}
// Two saves of the same version: exactly one wins, and the public copy matches it.
const contested=(await callable('saveTour',{tour:{...deletableTour,id:'tour-contested'},expectedVersion:0,requestId:requestId('contested')})).tour;
const saves=await Promise.all(['Contested A','Contested B'].map(name=>settled('saveTour',{tour:{...contested,name},expectedVersion:contested.version,requestId:requestId('contested')})));
assert.equal(saves.filter(save=>save.ok).length,1);
const winner=saves.find(save=>save.ok).value.tour.name;
assert.equal((await adminRead('mrt_tours_private/tour-contested')).name,winner);
assert.equal((await adminRead('mrt_tours_public/tour-contested')).name,winner);
// Emoji survive wherever a long message is cut; both alignments, so a cut must hit one.
for(const pad of ['','x']) {
 const notes=pad+'\u{1F3DC}'.repeat(20000),id='tour-emoji'+pad;
 await callable('saveTour',{tour:{...deletableTour,id,emoji:'\u{1F3DC}\uFE0F',notes},expectedVersion:0,requestId:requestId('emoji')});
 assert.ok((await adminRead('mrt_tours_private/'+id)).notes===notes,'long emoji text was damaged while saving');
}
assert.deepEqual(await adminRead('mrt_tours_private/tour-demo-1'),bystander);
assert.equal(await adminRead('mrt_tour_locks'),null,'every lock is released');

console.log(
  "Workflow suite passed: rating, intake, approval, manual payment, campaign, opt-out, Square payment, refund, and reminders.",
);
await deleteApp(app);
process.exit(0);
