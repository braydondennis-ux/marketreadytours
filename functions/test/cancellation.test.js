'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {refundTasks,cancellationPreview,cancellationMessage}=require('../lib/cancellation');
const {publicTourProjection}=require('../lib/domain');
const {planTourReminders}=require('../lib/reminders');
const tour={id:'tour',name:'<Tour>',date:'2027-01-01',sponsors:[{id:'sp',name:'<Sponsor>',paid:true,email:'sponsor@example.com'}]};
test('payment records supply amounts and references; manual payments stay unknown',()=>{
 assert.equal(Object.values(refundTasks(tour))[0].amountCents,null);
 const payments={session:{tourId:'tour',sponsorId:'sp',status:'paid',amountCents:4975,cloverPaymentId:'PAY123'},pending:{tourId:'tour',sponsorId:'sp',status:'pending'}};
 const tasks=Object.values(refundTasks(tour,payments));assert.equal(tasks.length,1);assert.equal(tasks[0].amountCents,4975);assert.equal(tasks[0].paymentId,'PAY123');
 assert.notEqual(cancellationPreview(tour,{}).previewKey,cancellationPreview(tour,payments).previewKey);
});
test('cancelled tours have no public projection or future reminders',()=>{
 const cancelled={...tour,cancelled:true};assert.equal(publicTourProjection(cancelled),null);assert.equal(planTourReminders({tour:cancelled,now:0}).size,0);
});
test('cancellation notices escape untrusted names and state refunds are pending',()=>{
 const message=cancellationMessage(tour,refundTasks(tour),'organizer@example.com');
 assert.equal(message.to,'organizer@example.com');assert.match(message.html,/&lt;Sponsor&gt;/);assert.doesNotMatch(message.html,/<Sponsor>/);assert.match(message.text,/No refund has been issued/);
});

test('Square partial collections require amount verification and keep invoice references',()=>{
 const squareTour={...tour,sponsors:[{id:'sp',signupId:'signup',paid:true}]};
 const tasks=Object.values(refundTasks(squareTour,{}, {inv:{tourId:'tour',signupId:'signup',status:'partially_paid',amountCents:9950}}));
 assert.equal(tasks.length,1);assert.equal(tasks[0].amountCents,null);assert.equal(tasks[0].paymentId,'inv');
});

test('Stripe payments link straight to the payment and never mention a Clover surcharge',()=>{
 const payments={cs_test_1:{tourId:'tour',sponsorId:'sp',status:'paid',provider:'stripe',amountCents:9950,stripePaymentIntentId:'pi_3Abc123',cloverPaymentId:'IGNORED'}};
 const [task]=Object.values(refundTasks(tour,payments));
 assert.equal(task.provider,'stripe');assert.equal(task.paymentId,'pi_3Abc123');assert.equal(task.amountCents,9950);
 assert.equal(task.paymentUrl,'https://dashboard.stripe.com/payments/pi_3Abc123');assert.equal(task.checkoutSessionId,'cs_test_1');
 assert.match(task.amountLabel,/Stripe/);assert.doesNotMatch(task.amountLabel,/Clover|surcharge/);
 // A missing or malformed id must not be spliced into a URL.
 const [bare]=Object.values(refundTasks(tour,{cs_test_2:{tourId:'tour',sponsorId:'sp',status:'paid',provider:'stripe',stripePaymentIntentId:'../evil'}}));
 assert.equal(bare.paymentUrl,'https://dashboard.stripe.com/payments');
 // A sponsor marked paid by Stripe with no surviving payment record still gets the link.
 const manual={...tour,sponsors:[{id:'sp',name:'S',paid:true,paymentMethod:'stripe',paymentRef:'pi_3Xyz'}]};
 assert.equal(Object.values(refundTasks(manual))[0].paymentUrl,'https://dashboard.stripe.com/payments/pi_3Xyz');
});
test('existing Clover payment records keep their Clover references',()=>{
 const [task]=Object.values(refundTasks(tour,{session:{tourId:'tour',sponsorId:'sp',status:'paid',provider:'clover',amountCents:4975,cloverPaymentId:'PAY123'}}));
 assert.equal(task.paymentId,'PAY123');assert.equal(task.paymentUrl,'https://www.clover.com/orders');assert.match(task.amountLabel,/Clover/);
});

test('a clean Stripe payment is marked for automatic refund; a flagged or id-less one is not',()=>{
 const pay=(extra)=>({cs:{tourId:'tour',sponsorId:'sp',status:'paid',provider:'stripe',amountCents:4975,stripePaymentIntentId:'pi_3Abc',...extra}});
 const [clean]=Object.values(refundTasks(tour,pay({})));
 assert.equal(clean.autoRefund,true);assert.match(clean.amountLabel,/Refunded automatically in full/);
 assert.equal(Object.values(refundTasks(tour,pay({needsReview:true})))[0].autoRefund,undefined);
 assert.equal(Object.values(refundTasks(tour,pay({stripePaymentIntentId:''})))[0].autoRefund,undefined);
 assert.equal(Object.values(refundTasks(tour,pay({provider:'clover',cloverPaymentId:'pi_3Abc'})))[0].autoRefund,undefined);
 const message=cancellationMessage(tour,refundTasks(tour,pay({})),'organizer@example.com');
 assert.match(message.text,/refunded automatically in full/);assert.doesNotMatch(message.text,/No refund has been issued/);
});
