import { assert, load } from './runtime.mjs';

const m = await load('server/index.ts');
let requests = 0;
const payments = m.createPayments({ env: {}, fetch: async () => { requests++; throw new Error('No network'); } });
for (const name of ['createCheckout', 'verifyEvent', 'completedCheckout', 'checkout', 'refund']) {
  assert.equal(typeof payments[name], 'function', name);
}
assert.equal(payments.createSheetPayment, undefined);
assert.equal(payments.simulated, undefined);
assert.match(payments.currency, /^[A-Z]{3}$/);
assert.match(payments.signatureHeader, /^[a-z][a-z0-9-]*$/);
assert.equal((await payments.createCheckout({})).code, 'INVALID_REQUEST');
assert.equal((await payments.verifyEvent('{}', null)).code, 'MISSING_SIGNATURE');
assert.equal(await payments.checkout(''), null);
assert.equal(requests, 0);
assert.throws(() => m.createPayments({ simulate: true }), RangeError);
console.log('hosted payments: separate surface and refusal checks passed');
