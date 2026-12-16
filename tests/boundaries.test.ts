import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayments, createNativePayments } from '../implementation/server/index.ts';

test('hosted and native payment clients expose separate responsibilities', async () => {
  const options = { env: {}, fetch: async () => { throw new Error('No network'); } };
  const hosted = createPayments(options as never);
  const native = createNativePayments(options as never);
  assert.equal('createSheetPayment' in hosted, false);
  assert.equal('publishableKey' in hosted, false);
  assert.equal('simulated' in hosted, false);
  assert.equal('createCheckout' in native, false);
  assert.equal('simulated' in native, false);
  assert.equal((await hosted.createCheckout({} as never)).code, 'INVALID_REQUEST');
  assert.equal((await native.createSheetPayment({} as never)).code, 'INVALID_REQUEST');
  assert.throws(() => createPayments({ simulate: true } as never), RangeError);
});
