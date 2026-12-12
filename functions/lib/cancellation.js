"use strict";
const {escapeHtml, stableHash} = require('./domain');
const {sponsorsWithFunds} = require('./sponsor-safety');
const CLOVER_LOOKUP = 'https://www.clover.com/orders';
const STRIPE_LOOKUP = 'https://dashboard.stripe.com/payments';
/* Deep link when the id is a plain Stripe PaymentIntent id; otherwise the payments list. */
function stripePaymentUrl(paymentId) {
  return /^pi_[A-Za-z0-9_]+$/.test(String(paymentId || '')) ? STRIPE_LOOKUP + '/' + paymentId : STRIPE_LOOKUP;
}
function refundTasks(tour, payments = {}, invoices = {}) {
  const tasks = {};
  const covered = new Set();
  for (const [id, payment] of Object.entries(payments).sort(([a],[b])=>a.localeCompare(b))) {
    if (payment.tourId !== tour.id || payment.status !== 'paid') continue;
    const sponsor = (tour.sponsors || []).find(s=>s.id === payment.sponsorId) || {};
    covered.add(payment.sponsorId);
    const stripe = payment.provider === 'stripe';
    const paymentId = stripe ? payment.stripePaymentIntentId || '' : payment.cloverPaymentId || '';
    /* Only a Stripe payment with a real PaymentIntent and nothing flagged for review is
       refunded without a person looking at it first. */
    const autoRefund = stripe && /^pi_[A-Za-z0-9_]+$/.test(paymentId) && payment.needsReview !== true;
    tasks['payment_' + id] = {
      id: 'payment_' + id, sponsorId: payment.sponsorId || '', sponsorName: sponsor.name || 'Sponsor',
      email: sponsor.email || '', phone: sponsor.phone || '', provider: payment.provider || 'clover',
      amountCents: Number.isFinite(payment.amountCents) ? payment.amountCents : null,
      amountLabel: autoRefund
        ? 'Paid through Stripe. Refunded automatically in full when the tour is cancelled.'
        : stripe
          ? 'Recorded sponsorship amount; confirm the charged total in Stripe before refunding.'
          : 'Recorded sponsorship amount; verify the final charged total and any surcharge in Clover.',
      paymentId, checkoutSessionId: payment.checkoutSessionId || id,
      paidAt: payment.paidAt || null,
      paymentUrl: stripe ? stripePaymentUrl(paymentId) : CLOVER_LOOKUP, status: 'pending',
      ...(autoRefund ? {autoRefund: true} : {}),
    };
  }
  for (const [id, invoice] of Object.entries(invoices).sort(([a],[b])=>a.localeCompare(b))) {
    if (invoice.tourId !== tour.id || !['paid','partially_paid'].includes(invoice.status)) continue;
    const sponsor = (tour.sponsors || []).find(s=>s.signupId === invoice.signupId) || {};
    if (sponsor.id) covered.add(sponsor.id);
    tasks['invoice_' + id] = {
      id:'invoice_' + id, sponsorId:sponsor.id || '', sponsorName:sponsor.name || 'Sponsor',
      email:sponsor.email || '', phone:sponsor.phone || '', provider:'square',
      amountCents:invoice.status === 'paid' && Number.isFinite(invoice.amountCents) ? invoice.amountCents : null,
      amountLabel:'Verify the amount actually collected and any prior refund in Square.',
      paymentId:id, checkoutSessionId:'', paidAt:invoice.updatedAt || null,
      paymentUrl:'https://squareup.com/dashboard/invoices', status:'pending',
    };
  }
  for (const sponsor of sponsorsWithFunds(tour.sponsors)) {
    if (covered.has(sponsor.id)) continue;
    tasks['sponsor_' + sponsor.id] = {
      id: 'sponsor_' + sponsor.id, sponsorId: sponsor.id, sponsorName: sponsor.name || 'Sponsor',
      email: sponsor.email || '', phone: sponsor.phone || '', provider: sponsor.paymentMethod || 'manual',
      amountCents: null, amountLabel: 'Amount not recorded. Check the original payment before refunding.',
      paymentId: sponsor.paymentRef || '', checkoutSessionId: '', paidAt: sponsor.paidAt || null,
      paymentUrl: sponsor.paymentMethod === 'stripe' ? stripePaymentUrl(sponsor.paymentRef)
        : sponsor.paymentMethod === 'clover' ? CLOVER_LOOKUP : '', status: 'pending',
    };
  }
  return tasks;
}
function cancellationPreview(tour, payments, invoices) {
  const tasks = tour.cancellation?.refundTasks || refundTasks(tour, payments, invoices);
  return {tourId: tour.id, name: tour.name, date: tour.date, version: tour.version || 0,
    cancelled: tour.cancelled === true, tasks: Object.values(tasks),
    previewKey: stableHash(JSON.stringify(tasks)), notificationEmail: tour.cancellation?.notificationEmail || ''};
}
function cancellationMessage(tour, tasks, email, late = false) {
  const heading = late ? 'Payment received after tour cancellation' : 'Tour cancelled';
  const lines = Object.values(tasks).map(t => `${t.sponsorName}: ${t.amountCents == null ? 'Amount needs verification' : '$' + (t.amountCents / 100).toFixed(2)}\n${t.amountLabel}\nContact: ${t.email || t.phone || 'Not recorded'}\nPayment ID: ${t.paymentId || 'Not recorded'}\nCheckout reference: ${t.checkoutSessionId || 'Not recorded'}${t.paymentUrl ? '\nPayment lookup: ' + t.paymentUrl : ''}\nRefund status: ${t.autoRefund ? 'automatic Stripe refund; shows as resolved in the app once issued' : 'pending'}`);
  /* Only promise an automatic refund when one is actually owed on this notice. */
  const all = Object.values(tasks);
  const auto = all.filter(t => t.autoRefund).length;
  const stance = !auto
    ? 'No refund has been issued by MarketReady Tours. Review each payment, including any existing dispute, before taking action.'
    : auto === all.length
      ? 'Payments made through Stripe are refunded automatically in full. One that could not be refunded stays listed as pending in the app.'
      : 'Payments made through Stripe are refunded automatically in full; one that could not be refunded stays listed as pending in the app. No other payment is refunded by MarketReady Tours. Review each of those, including any existing dispute, before taking action.';
  const text = `${heading}: ${tour.name} (${tour.date})\n\n${stance}\n\n${lines.length ? lines.join('\n\n') : 'No recorded paid sponsors at cancellation.'}\n\nOpen the app and select Cancelled tours to track and resolve these tasks:\nhttps://marketreadytours.com/app/`;
  return {to: email, subject: `${heading}: ${tour.name}`, text,
    html: `<h1>${escapeHtml(heading)}</h1><div style="white-space:pre-wrap">${escapeHtml(text)}</div>`};
}
module.exports = {refundTasks, cancellationPreview, cancellationMessage};
