import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { addAllowlistEntry, listAllowlist, removeAllowlistEntry } from '../dist/database-allowlist.js';

const project = '22222222-2222-4222-8222-222222222222';
const userToken = `rdc_${'x'.repeat(43)}`;
const entry = { name: 'office', address: '203.0.113.10/32' };

const fixture = async ({ token, status, body }, run) => {
  const previous = process.env.RDC_TOKEN;
  const fetch = globalThis.fetch;
  const writes = { stdout: process.stdout.write, stderr: process.stderr.write };
  const output = { stdout: '', stderr: '' };
  const requests = [];
  process.env.RDC_TOKEN = token;
  for (const name of ['stdout', 'stderr']) {
    // The test runner reports through stdout with binary chunks while a test waits; pass those through.
    process[name].write = (chunk, ...rest) => {
      if (typeof chunk !== 'string') {
        return writes[name].call(process[name], chunk, ...rest);
      }
      output[name] += chunk;
      return true;
    };
  }
  globalThis.fetch = async (url, options) => {
    const { pathname, search } = new URL(url);
    requests.push({ method: options.method, path: `${pathname}${search}`, body: options.body });
    return new Response(JSON.stringify(body), { status });
  };
  try {
    await run({ requests, output });
  } finally {
    globalThis.fetch = fetch;
    process.stdout.write = writes.stdout;
    process.stderr.write = writes.stderr;
    if (previous === undefined) {
      delete process.env.RDC_TOKEN;
    } else {
      process.env.RDC_TOKEN = previous;
    }
  }
};
const createScope = (values) => ({
  kind: 'rdb',
  database: 'orders-db',
  project,
  apiUrl: undefined,
  json: false,
  debug: false,
  signal: new AbortController().signal,
  ...values,
});
const base = `/v1/projects/${project}/databases`;

for (const [address, body] of [
  ['203.0.113.10', { name: 'office', address: '203.0.113.10' }],
  [null, { name: 'office' }],
]) {
  test(`adding ${address ?? 'the observed address'} sends one entry and says how to remove it`, () =>
    fixture({ token: userToken, status: 201, body: { status: 'ADDED', entry } }, async ({ requests, output }) => {
      await addAllowlistEntry({ ...createScope({}), name: 'office', address });
      assert.deepEqual(
        requests.map((request) => ({ ...request, body: JSON.parse(request.body) })),
        [{ method: 'POST', path: `${base}/relational-databases/orders-db/allowlist-entries`, body }],
      );
      assert.match(output.stdout, /203\.0\.113\.10 is allowed permanently on orders-db as "office"/);
      assert.match(output.stdout, /rdc rdb revoke orders-db --project \S+ --no-expire --ip 203\.0\.113\.10\n$/);
      assert.equal(output.stderr, '');
    }));
}

test('an address a saved entry contains warns with its name and succeeds', () =>
  fixture(
    {
      token: userToken,
      status: 201,
      body: { status: 'ALREADY_ALLOWED', entry: { name: 'hq\u001b[2J', address: '203.0.113.0/24' } },
    },
    async ({ output }) => {
      await addAllowlistEntry({ ...createScope({}), name: 'office', address: null });
      assert.match(
        output.stderr,
        /Warning: Your IP address is already allowed permanently on orders-db by "hq \[2J" \(203\.0\.113\.0\/24\)\. Nothing/,
      );
      assert.ok(!output.stderr.includes('\u001b'));
      assert.equal(output.stdout, '');
    },
  ));

test('removing sends the exact address', () =>
  fixture({ token: userToken, status: 200, body: { entry } }, async ({ requests, output }) => {
    await removeAllowlistEntry({ ...createScope({ kind: 'mdb' }), address: '203.0.113.0/24' });
    assert.deepEqual(requests, [
      {
        method: 'DELETE',
        path: `${base}/memory-databases/orders-db/allowlist-entries?address=203.0.113.0%2F24`,
        body: undefined,
      },
    ]);
    assert.match(output.stdout, /^Removed "office" \(203\.0\.113\.10\) from the IP allowlist of orders-db\./);
  }));

test('a range that allows every address is explained', () =>
  fixture(
    { token: userToken, status: 400, body: { message: 'IP_ALLOWLIST_RANGE_UNRESTRICTED' } },
    async ({ output }) => {
      await assert.rejects(
        addAllowlistEntry({ ...createScope({}), name: 'all', address: '0.0.0.0/0' }),
        /allows every address, so nothing was saved/,
      );
      assert.equal(output.stdout, '');
    },
  ));

for (const [code, message] of [
  ['IP_ALLOWLIST_LAST_ENTRY', /last entry.*every address could connect/],
  ['IP_ALLOWLIST_DISABLED', /allowlist is off/],
]) {
  test(`${code} is explained`, () =>
    fixture({ token: userToken, status: 409, body: { message: code } }, async () => {
      await assert.rejects(removeAllowlistEntry({ ...createScope({}), address: '203.0.113.10' }), message);
    }));
}

test('the list shows saved entries, temporary access and the gateway', () =>
  fixture(
    {
      token: userToken,
      status: 200,
      body: {
        enabled: true,
        allowInternalGateway: true,
        entries: [entry],
        temporaryAccesses: [
          {
            id: '33333333-3333-4333-8333-333333333333',
            address: '198.51.100.7/32',
            openedBy: { type: 'SERVICE_ACCOUNT', name: 'CI' },
            expiresAt: '2030-01-01T14:32:00.000Z',
          },
        ],
      },
    },
    async ({ output }) => {
      await listAllowlist(createScope({}));
      assert.deepEqual(output.stdout.split('\n'), [
        'ADDRESS       NAME    OPENED BY  EXPIRES',
        '203.0.113.10  office  -          never',
        '198.51.100.7  -       CI         14:32 UTC',
        'Connections through the RDC internal gateway are allowed.',
        '',
      ]);
    },
  ));

test('a list that is off says every address can connect', () =>
  fixture(
    {
      token: userToken,
      status: 200,
      body: { enabled: false, allowInternalGateway: false, entries: [], temporaryAccesses: [] },
    },
    async ({ output }) => {
      await listAllowlist(createScope({}));
      assert.equal(output.stdout, 'The IP allowlist of orders-db is off, so every address can connect.\n');
    },
  ));

test('a service account is refused before a request and pointed to --expire', () =>
  fixture({ token: `rdcs_${'x'.repeat(43)}`, status: 201, body: {} }, async ({ requests }) => {
    await assert.rejects(
      addAllowlistEntry({ ...createScope({}), name: 'ci', address: null }),
      /need a user login: run rdc login\. In CI, .*--expire/,
    );
    assert.deepEqual(requests, []);
  }));

test('options that do not belong together are refused before a request', () => {
  const run = (command, ...args) =>
    spawnSync(process.execPath, ['dist/main.js', 'rdb', command, 'orders-db', '--project', project, ...args], {
      encoding: 'utf8',
      env: { ...process.env, RDC_TOKEN: 'invalid', CI: '1' },
    });
  for (const [command, args, message] of [
    ['allow', ['--expire', '30m', '--no-expire', '--name', 'office'], /Choose one of these/],
    ['allow', ['--no-expire', '--expire', '30m', '--name', 'office'], /Choose one of these/],
    ['allow', ['--expire', '30m', '--ip', '203.0.113.10'], /only for --no-expire/],
    ['allow', ['--ip', '203.0.113.10', '--name', 'office'], /Choose one of these/],
    ['allow', ['--no-expire'], /--name office/],
    ['allow', ['--no-expire', '--name', ' '], /--name office/],
    ['revoke', ['--ip', '203.0.113.10'], /only for --no-expire/],
    ['revoke', ['--no-expire'], /--ip <address>/],
  ]) {
    const result = run(command, ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
  assert.match(run('allow', '--no-expire', '--name', 'office').stderr, /Invalid RDC_TOKEN/);
  assert.match(run('revoke', '--no-expire', '--ip', '203.0.113.10').stderr, /Invalid RDC_TOKEN/);
});
