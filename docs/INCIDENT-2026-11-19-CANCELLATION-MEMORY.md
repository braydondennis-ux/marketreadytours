# Cancellation memory failures discovered November 23

The November 19 cancellation release added atomic multi-location transactions but left most
writers at the default 256 MiB and concurrency 80. Cloud Run recorded deleteTour termination
at 262, 263 and 291 MiB around 19:14–19:16 UTC that day. Client diagnostics reported failed
cancellation calls from an older frontend release. Local isolated tests did not expose the
production-size memory pressure. Successful deployment and green CI were insufficient proof
of this path under production load.

## Mitigation

Use 1 GiB and concurrency 1 for every function that uses the root transaction helper:
saveTour, deleteTour, approveListingRequest, approveSponsorSignup, markSponsorPaid,
cloverWebhook and squareWebhook. The fenced createSponsorInvoice receives the same source
profile but must NOT be deployed. Preserve saveTour's 20-instance limit and no-email-secret
configuration. Auth, App Check, payment logic and cancellation behavior are unchanged.

Regression tests assert the effective endpoint configuration rather than just source text.
This is memory headroom and per-instance isolation, not a redesign of the transaction.
Future work: reduce transaction scope/data copies and add representative-size load validation.
A root transaction remains sensitive to overall database growth.

## Audit scope and verification

The read-only audit uses public data plus private scalar status/version fields and shallow
record IDs. It does not export private customer records, payment bodies or evaluation content.
Therefore it checks version and evaluation counts, not every private/public field or score.
No production cancellation, refund, payment or test email is performed.

At discovery: 30 ACTIVE functions; green scheduled validation; site and app available;
no cancellation records; no pending/failed outbox jobs; no overdue reminder jobs. No other
backend errors after the November 19 cancellation incident were found in the audit window.
All paid checkout records still reference existing tours. Historical saved paid-tour IDs
remain present. These checks cannot detect cancellation or refund handled outside the app.

Deployment verification will be recorded after rollout.
