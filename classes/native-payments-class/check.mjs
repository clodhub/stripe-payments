import { assert, load } from './runtime.mjs';

const m = await load('server/index.ts');
const native = m.createNativePayments({ env: {}, fetch: async () => { throw new Error('No network'); } });
assert.equal(typeof native.createSheetPayment, 'function');
assert.equal(native.publishableKey, null);
assert.equal(native.createCheckout, undefined);
assert.equal(native.simulated, undefined);
assert.equal((await native.createSheetPayment({})).code, 'INVALID_REQUEST');
console.log('native payment hand-off: unconfigured and invalid requests checked');
