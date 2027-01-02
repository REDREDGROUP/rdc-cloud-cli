import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { createSecureContext, getCACertificates, setDefaultCACertificates, TLSSocket } from 'node:tls';
import { allowDatabaseAccess, revokeDatabaseAccess } from '../dist/database-access.js';

const project = '22222222-2222-4222-8222-222222222222';
const accessId = '33333333-3333-4333-8333-333333333333';
const token = `rdcs_${'x'.repeat(43)}`;
const expiresAt = '2030-01-01T14:32:00.000Z';
const directory = mkdtempSync(join(tmpdir(), 'rdc-access-'));
const keyPath = join(directory, 'key.pem');
const certificatePath = join(directory, 'certificate.pem');
const trustedCertificates = getCACertificates('default');

before(() => {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
      '-keyout',
      keyPath,
      '-out',
      certificatePath,
    ],
    { stdio: 'ignore' },
  );
});
after(() => {
  rmSync(directory, { recursive: true, force: true });
});

// A database behind a proxy that disconnects a refused address after the TLS hello, like the real endpoint.
const startDatabase = async ({ kind, refusals }) => {
  const secureContext = createSecureContext({ key: readFileSync(keyPath), cert: readFileSync(certificatePath) });
  const sockets = new Set();
  const state = { attempts: 0 };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    const acceptTls = () => {
      state.attempts += 1;
      if (state.attempts <= refusals) {
        socket.once('data', () => socket.destroy());
        return;
      }
      new TLSSocket(socket, { isServer: true, secureContext }).on('error', () => undefined);
    };
    if (kind === 'mdb') {
      acceptTls();
      return;
    }
    socket.once('data', (request) => {
      assert.deepEqual([...request], [0, 0, 0, 8, 4, 210, 22, 47]);
      acceptTls();
      socket.write('S');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: server.address().port,
    state,
    close: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      return new Promise((resolve) => server.close(resolve));
    },
  };
};

const fixture = async (run) => {
  const previous = process.env.RDC_TOKEN;
  const fetch = globalThis.fetch;
  const writes = { stdout: process.stdout.write, stderr: process.stderr.write };
  const output = { stdout: '', stderr: '' };
  const requests = [];
  const answers = { POST: { status: 201, body: {} }, DELETE: { status: 200, body: { closedCount: 1 } } };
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
    requests.push({ method: options.method, path: new URL(url).pathname, body: options.body, options });
    const answer = answers[options.method];
    if (answer === null) {
      throw new TypeError('fetch failed');
    }
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
  setDefaultCACertificates([...trustedCertificates, readFileSync(certificatePath, 'utf8')]);
  try {
    await run({ answers, requests, output });
  } finally {
    setDefaultCACertificates(trustedCertificates);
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
const granted = ({ port, status }) => ({
  status,
  hostname: 'localhost',
  port,
  access: { id: accessId, address: '203.0.113.7/32', expiresAt },
});
const allow = (values) =>
  allowDatabaseAccess({ durationMinutes: 30, waitTimeoutMs: 10000, ...createScope({}), ...values });
const methods = (requests) => requests.map((request) => request.method);

for (const [kind, collection] of [
  ['rdb', 'relational-databases'],
  ['mdb', 'memory-databases'],
]) {
  test(`${kind} allow waits until a refused address is accepted`, () =>
    fixture(async ({ answers, requests, output }) => {
      const database = await startDatabase({ kind, refusals: 1 });
      try {
        answers.POST.body = granted({ port: database.port, status: 'OPENED' });
        await allow({ kind });
        assert.equal(database.state.attempts, 2);
        assert.deepEqual(methods(requests), ['POST']);
        assert.equal(requests[0].path, `/v1/projects/${project}/databases/${collection}/orders-db/temporary-accesses`);
        assert.deepEqual(JSON.parse(requests[0].body), { durationMinutes: 30 });
        assert.equal(output.stdout, '203.0.113.7 can connect to orders-db until 14:32 UTC.\n');
        assert.match(output.stderr, /^Waiting for orders-db to accept 203\.0\.113\.7\.\.\. 0s\n$/);
        assert.ok(!`${output.stdout}${output.stderr}`.includes(token));
      } finally {
        await database.close();
      }
    }));
}

test('a renewed access warns, keeps standard output for the result and prints JSON', () =>
  fixture(async ({ answers, output }) => {
    const database = await startDatabase({ kind: 'rdb', refusals: 0 });
    try {
      answers.POST.body = { ...granted({ port: database.port, status: 'RENEWED' }), internal: 'must-not-leak' };
      await allow({ json: true });
      assert.deepEqual(JSON.parse(output.stdout), granted({ port: database.port, status: 'RENEWED' }));
      assert.match(output.stderr, /Warning: 203\.0\.113\.7 already has temporary access.*updated to 14:32 UTC/);
    } finally {
      await database.close();
    }
  }));

for (const [status, warning] of [
  ['ALREADY_ALLOWED', /Warning: Your IP address is already allowed permanently on orders-db\. Nothing was added\./],
  ['NOT_REQUIRED', /Warning: The IP allowlist of orders-db is off/],
]) {
  test(`${status} warns and succeeds without connecting`, () =>
    fixture(async ({ answers, requests, output }) => {
      answers.POST.body = { status, hostname: 'localhost', port: 1, access: null };
      await allow({});
      assert.match(output.stderr, warning);
      assert.equal(output.stdout, '');
      assert.deepEqual(methods(requests), ['POST']);
    }));
}

test('a database that never accepts the address fails and closes only what this run opened', () =>
  fixture(async ({ answers, requests }) => {
    const database = await startDatabase({ kind: 'mdb', refusals: Number.POSITIVE_INFINITY });
    try {
      answers.POST.body = granted({ port: database.port, status: 'OPENED' });
      await assert.rejects(allow({ kind: 'mdb', waitTimeoutMs: 500 }), /did not accept a connection.*203\.0\.113\.7/);
      assert.deepEqual(methods(requests), ['POST', 'DELETE']);

      answers.POST.body = granted({ port: database.port, status: 'RENEWED' });
      await assert.rejects(allow({ kind: 'mdb', waitTimeoutMs: 500 }), /did not accept a connection/);
      assert.deepEqual(methods(requests), ['POST', 'DELETE', 'POST']);
    } finally {
      await database.close();
    }
  }));

test('an interrupt while waiting closes the access, and a failed close says when it ends', () =>
  fixture(async ({ answers, requests, output }) => {
    const database = await startDatabase({ kind: 'mdb', refusals: Number.POSITIVE_INFINITY });
    try {
      answers.POST.body = granted({ port: database.port, status: 'OPENED' });
      answers.DELETE = null;
      const controller = new AbortController();
      setTimeout(() => controller.abort('SIGINT'), 200);
      await assert.rejects(allow({ kind: 'mdb', signal: controller.signal }), (error) => {
        assert.ok(error === 'SIGINT' || error.name === 'AbortError');
        return true;
      });
      assert.deepEqual(methods(requests), ['POST', 'DELETE']);
      assert.match(output.stderr, /could not be closed\. It ends at 14:32 UTC/);
    } finally {
      await database.close();
    }
  }));

test('an untrusted certificate is an error, not a reason to keep waiting', () =>
  fixture(async ({ answers, requests }) => {
    const database = await startDatabase({ kind: 'rdb', refusals: 0 });
    setDefaultCACertificates(trustedCertificates);
    try {
      answers.POST.body = granted({ port: database.port, status: 'OPENED' });
      await assert.rejects(allow({}), /certificate of localhost could not be verified/);
      assert.deepEqual(methods(requests), ['POST', 'DELETE']);
    } finally {
      await database.close();
    }
  }));

test('a refused or lost request opens no connection and is not repeated', () =>
  fixture(async ({ answers, requests }) => {
    answers.POST = { status: 409, body: { message: 'DATABASE_EXTERNAL_ACCESS_DISABLED' } };
    await assert.rejects(allow({}), /no external hostname.*\(DATABASE_EXTERNAL_ACCESS_DISABLED\)/);
    answers.POST = null;
    await assert.rejects(allow({}), /Access may be open for up to 30 minutes.*rdc rdb revoke/);
    assert.deepEqual(methods(requests), ['POST', 'POST']);
  }));

test('revoke closes without an ID and succeeds when nothing was open', () =>
  fixture(async ({ answers, requests, output }) => {
    await revokeDatabaseAccess(createScope({}));
    answers.DELETE.body = { closedCount: 0 };
    await revokeDatabaseAccess(createScope({ database: 'my db' }));
    assert.deepEqual(methods(requests), ['DELETE', 'DELETE']);
    assert.equal(requests[0].body, undefined);
    assert.ok(requests[1].path.endsWith('/relational-databases/my%20db/temporary-accesses'));
    assert.match(output.stdout, /Temporary access to orders-db revoked\.[\s\S]*You have no temporary access to my db/);
  }));

test('the command needs a duration from 1m to 2h before it sends anything', () => {
  const run = (...args) =>
    spawnSync(process.execPath, ['dist/main.js', 'rdb', 'allow', 'orders-db', '--project', project, ...args], {
      encoding: 'utf8',
      env: { ...process.env, RDC_TOKEN: 'invalid', CI: '1' },
    });
  const missing = run();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Choose one of these:\n {2}--expire 30m .*\n {2}--no-expire --name <name>/);
  for (const value of ['0m', '121m', '3h', '30', '30s', '1.5h']) {
    const invalid = run('--expire', value);
    assert.equal(invalid.status, 1, value);
    assert.match(invalid.stderr, /from 1m to 2h/, value);
  }
  for (const value of ['1m', '120m', '2h']) {
    assert.match(run('--expire', value).stderr, /Invalid RDC_TOKEN/, value);
  }
});
