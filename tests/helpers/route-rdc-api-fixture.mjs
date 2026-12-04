// Test-owned routing: fixture tokens never leave the local test server.
import assert from 'node:assert/strict';

const fetch = globalThis.fetch;
const fixture = new URL(process.env.RDC_TEST_API_URL);
assert.equal(fixture.hostname, '127.0.0.1');
assert.equal(fixture.protocol, 'http:');

globalThis.fetch = (input, init) => {
  const requested = new URL(input);
  assert.equal(requested.origin, 'https://developer-api.redredgroup.com');
  assert.equal(init.redirect, 'error');
  return fetch(new URL(`${requested.pathname}${requested.search}`, fixture), init);
};
