import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { addDomain, listDomains, removeDomain, verifyDomain } from '../dist/domain-action.js';

const resourceId = '11111111-1111-4111-8111-111111111111';
const project = '22222222-2222-4222-8222-222222222222';
const token = `rdc_${'x'.repeat(43)}`;
const domain = {
  hostname: 'shop.example.com',
  type: 'CUSTOM',
  status: 'PENDING',
  targetPort: 3000,
  cnameTarget: 'web.platform.example.test',
  readiness: { state: 'WAITING_DNS', errorCode: null, checkedAt: null },
};
const scope = {
  product: 'ce',
  resourceId,
  project,
  apiUrl: undefined,
  json: false,
  debug: false,
  signal: new AbortController().signal,
};

const fixture = async (run) => {
  const previous = process.env.RDC_TOKEN;
  const fetch = globalThis.fetch;
  const write = process.stdout.write;
  const requests = [];
  let output = '';
  process.env.RDC_TOKEN = token;
  // The test runner reports through stdout with binary chunks while a test waits; pass those through.
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') {
      return write.call(process.stdout, chunk, ...rest);
    }
    output += chunk;
    return true;
  };
  const state = { status: 200, body: { items: [domain] } };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify(state.body), { status: state.status });
  };
  try {
    await run({ state, requests, output: () => output });
  } finally {
    globalThis.fetch = fetch;
    process.stdout.write = write;
    if (previous === undefined) {
      delete process.env.RDC_TOKEN;
    } else {
      process.env.RDC_TOKEN = previous;
    }
  }
};

test('domain list prints a table, and only known fields as JSON', () =>
  fixture(async ({ state, requests, output }) => {
    state.body = { items: [{ ...domain, internal: 'must-not-leak' }] };
    await listDomains(scope);
    assert.match(output(), /HOSTNAME\s+TYPE\s+STATUS\s+CONNECTION\s+CNAME TARGET/);
    assert.match(output(), /shop\.example\.com\s+CUSTOM\s+PENDING\s+WAITING_DNS\s+web\.platform\.example\.test/);
    assert.ok(requests[0].url.endsWith(`/v1/projects/${project}/compute/containers/${resourceId}/domains`));
    assert.equal(requests[0].options.method, 'GET');
    assert.equal(requests[0].options.headers.Authorization, `Bearer ${token}`);
    assert.ok(!output().includes(token));
  }).then(() =>
    fixture(async ({ state, output }) => {
      state.body = { items: [{ ...domain, internal: 'must-not-leak' }] };
      await listDomains({ ...scope, json: true });
      assert.deepEqual(JSON.parse(output()), { items: [domain] });
    }),
  ));

test('domain add sends the port for a container and none for an application', () =>
  fixture(async ({ state, requests, output }) => {
    state.status = 201;
    state.body = domain;
    await addDomain({ ...scope, hostname: 'shop.example.com', port: 3000 });
    await addDomain({ ...scope, product: 'ca', resourceId: 'web', hostname: 'shop.example.com', port: null });
    assert.equal(requests[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(requests[0].options.body), { hostname: 'shop.example.com', port: 3000 });
    assert.ok(requests[1].url.endsWith(`/v1/projects/${project}/compute/applications/web/domains`));
    assert.deepEqual(JSON.parse(requests[1].options.body), { hostname: 'shop.example.com' });
    assert.match(output(), /CNAME {2}shop\.example\.com {2}-> {2}web\.platform\.example\.test/);
    assert.match(output(), /rdc ca domain list/);
  }));

test('domain commands validate input before any request', () =>
  fixture(async ({ requests }) => {
    await assert.rejects(addDomain({ ...scope, hostname: 'https://shop.example.com', port: 3000 }), /lowercase/);
    await assert.rejects(addDomain({ ...scope, hostname: 'Shop.example.com', port: 3000 }), /lowercase/);
    await assert.rejects(addDomain({ ...scope, hostname: 'shop.example.com', port: null }), /--port/);
    await assert.rejects(listDomains({ ...scope, project: 'my-project' }), /project-uuid/);
    await assert.rejects(verifyDomain({ ...scope, resourceId: '..', hostname: 'shop.example.com' }), /UUID or name/);
    assert.equal(requests.length, 0);
  }));

test('domain remove needs --yes without a terminal and then sends one DELETE', () =>
  fixture(async ({ state, requests, output }) => {
    state.body = { deleted: true };
    await assert.rejects(removeDomain({ ...scope, hostname: 'shop.example.com', yes: false }), /--yes/);
    assert.equal(requests.length, 0);
    await removeDomain({ ...scope, hostname: 'shop.example.com', yes: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.method, 'DELETE');
    assert.ok(requests[0].url.endsWith(`/containers/${resourceId}/domains/shop.example.com`));
    assert.equal(output(), 'Domain removed: shop.example.com\n');
  }));

test('domain verify posts to the hostname and reports the current connection', () =>
  fixture(async ({ state, requests, output }) => {
    state.body = domain;
    await verifyDomain({ ...scope, hostname: 'shop.example.com' });
    assert.ok(requests[0].url.endsWith('/domains/shop.example.com/verify'));
    assert.equal(requests[0].options.method, 'POST');
    assert.match(output(), /Current connection: WAITING_DNS/);
  }));

test('domain commands explain known failures and permission denials', () =>
  fixture(async ({ state }) => {
    state.status = 409;
    state.body = { message: 'DOMAIN_ALREADY_EXISTS' };
    await assert.rejects(
      addDomain({ ...scope, hostname: 'shop.example.com', port: 3000 }),
      /already registered\. \(DOMAIN_ALREADY_EXISTS\)/,
    );
    state.status = 403;
    state.body = { message: 'IAM_PERMISSION_DENIED', requiredPermission: 'container_engine.domains.manage' };
    await assert.rejects(
      removeDomain({ ...scope, hostname: 'shop.example.com', yes: true }),
      /HTTP 403, IAM_PERMISSION_DENIED[\s\S]*Missing permission: container_engine\.domains\.manage/,
    );
  }));

test('domain commands refuse a service account token before any request', () =>
  fixture(async ({ requests }) => {
    process.env.RDC_TOKEN = `rdcs_${'x'.repeat(43)}`;
    await assert.rejects(listDomains(scope), /rdc login/);
    assert.equal(requests.length, 0);
  }));

test('domain help lists the commands under both product groups', () => {
  const run = (args) => spawnSync(process.execPath, ['dist/main.js', ...args], { encoding: 'utf8' });

  assert.match(
    run(['ce', 'domain', '--help']).stdout,
    /Usage: rdc ce domain[\s\S]*list[\s\S]*add[\s\S]*remove[\s\S]*verify/,
  );
  assert.match(run(['ce', 'domain', 'add', '--help']).stdout, /<resource> <hostname>[\s\S]*--port <port>/);
  assert.doesNotMatch(run(['ca', 'domain', 'add', '--help']).stdout, /--port/);
  assert.match(run(['ca', 'domain', 'remove', '--help']).stdout, /<application> <hostname>[\s\S]*--yes/);
});
