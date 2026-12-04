import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const run = (args, env) =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        new URL('./helpers/register-keyring.mjs', import.meta.url).href,
        'dist/main.js',
        ...(env?.RDC_TEST_API_URL ? ['--api-url', env.RDC_TEST_API_URL] : []),
        ...args,
      ],
      { env: { ...process.env, RDC_TOKEN: undefined, ...env } },
    );
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
    });
    child.stderr.on('data', (data) => {
      output += data;
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, output }));
  });

test('headless login saves restricted credentials, whoami uses them, logout revokes and removes them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rdc-cli-test-'));

  const secret = `rdc_${'a'.repeat(43)}`;
  let polls = 0;
  let revoked = false;
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';

    for await (const chunk of req) {
      body += chunk;
    }

    requests.push({
      url: req.url,
      body,
      authorization: req.headers.authorization,
      userAgent: req.headers['user-agent'],
    });
    res.setHeader('Content-Type', 'application/json');

    if (req.url === '/v1/auth/device/authorize') {
      res.end(
        JSON.stringify({
          device_code: 'private-device-code',
          user_code: 'BCDF-GHJK',
          verification_uri: 'https://console.example.test/auth/cli',
          verification_uri_complete: 'https://console.example.test/auth/cli?user_code=BCDF-GHJK',
          expires_in: 60,
          interval: 1,
        }),
      );
    } else if (req.url === '/v1/auth/token') {
      polls++;

      if (polls === 1) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'authorization_pending' }));
      } else {
        res.end(JSON.stringify({ access_token: secret, token_type: 'Bearer', expires_in: 2592000 }));
      }
    } else if (req.url === '/v1/auth/profile') {
      res.end(JSON.stringify({ id: 'user-id', email: 'test@example.test', name: 'Test' }));
    } else if (req.url === '/v1/auth/logout') {
      revoked = true;
      res.end(JSON.stringify({ revoked: true }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const api = `http://127.0.0.1:${address.port}`;
    const env = { RDC_TEST_CONFIG_DIR: directory, RDC_TEST_API_URL: api };

    const login = await run(['login', '--no-browser', '--device-name', 'Test laptop'], env);

    assert.equal(login.code, 0, login.output);
    assert.match(login.output, /BCDF-GHJK/);
    assert.doesNotMatch(login.output, /private-device-code|rdc_aaaa/);
    const credentials = JSON.parse(await readFile(join(directory, 'credentials.json'), 'utf8'));
    assert.equal(credentials.token, undefined);
    assert.equal(credentials.storage, 'os-keyring');
    assert.equal((await stat(join(directory, 'credentials.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal(new URLSearchParams(requests[0].body).get('client_id'), 'rdc-cli');
    assert.equal(new URLSearchParams(requests[0].body).get('name'), 'Test laptop');
    assert.equal(new URLSearchParams(requests[0].body).has('device_name'), false);
    assert.match(requests[0].userAgent, /^rdc-cli\/[0-9.]+ \([a-z0-9]+; [a-z0-9]+\) Node\/[0-9.]+$/);
    assert.equal(requests[1].userAgent, requests[0].userAgent);
    assert.equal(
      new URLSearchParams(requests[1].body).get('grant_type'),
      'urn:ietf:params:oauth:grant-type:device_code',
    );

    const whoami = await run(['whoami'], env);

    assert.equal(whoami.code, 0);
    assert.match(whoami.output, /test@example.test/);

    const wrong = await run(['whoami', '--api-url', 'https://untrusted.example.test'], env);

    assert.equal(wrong.code, 1);
    assert.match(wrong.output, /does not match/);

    const logout = await run(['logout'], env);

    assert.equal(logout.code, 0, logout.output);
    assert.equal(revoked, true);
    assert.equal(requests.at(-1).authorization, `Bearer ${secret}`);

    await assert.rejects(readFile(join(directory, 'credentials.json')), { code: 'ENOENT' });
  } finally {
    await new Promise((resolve) => server.close(resolve));

    await rm(directory, { recursive: true, force: true });
  }
});

test('denied login never persists credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rdc-cli-denied-'));

  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');

    if (req.url === '/v1/auth/device/authorize') {
      res.end(
        JSON.stringify({
          device_code: 'private',
          user_code: 'BCDF-GHJK',
          verification_uri: 'https://console.example.test/auth/cli',
          verification_uri_complete: 'https://console.example.test/auth/cli?user_code=BCDF-GHJK',
          expires_in: 60,
          interval: 1,
        }),
      );
    } else {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'access_denied' }));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');

    const result = await run(['login', '--no-browser'], {
      RDC_TEST_CONFIG_DIR: directory,
      RDC_TEST_API_URL: `http://127.0.0.1:${address.port}`,
    });

    assert.equal(result.code, 1);
    assert.match(result.output, /denied/);

    await assert.rejects(readFile(join(directory, 'credentials.json')), { code: 'ENOENT' });
  } finally {
    await new Promise((resolve) => server.close(resolve));

    await rm(directory, { recursive: true, force: true });
  }
});

for (const status of [200, 503]) {
  test(`vault write failure revokes the issued login or reports unconfirmed revocation (${status})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rdc-vault-login-fail-'));
    const token = `rdc_${'c'.repeat(43)}`;
    let revoked = false;
    const server = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/auth/device/authorize') {
        res.end(
          JSON.stringify({
            device_code: 'synthetic',
            user_code: 'BCDF-GHJK',
            verification_uri: 'https://console.example.test/auth/cli',
            verification_uri_complete: 'https://console.example.test/auth/cli?user_code=BCDF-GHJK',
            expires_in: 60,
            interval: 1,
          }),
        );
      } else if (req.url === '/v1/auth/token') {
        res.end(JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: 3600 }));
      } else if (req.url === '/v1/auth/logout') {
        assert.equal(req.headers.authorization, `Bearer ${token}`);
        revoked = true;
        res.statusCode = status;
        res.end('{}');
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    try {
      const result = await run(['login', '--no-browser'], {
        RDC_TEST_CONFIG_DIR: directory,
        RDC_TEST_API_URL: `http://127.0.0.1:${server.address().port}`,
        RDC_TEST_VAULT_FAILURE: 'write',
      });
      assert.equal(result.code, 1);
      assert.equal(revoked, true);
      assert.match(
        result.output,
        status === 200 ? /new login token was revoked/ : /Review the device token in Console/,
      );
      assert.doesNotMatch(result.output, /SYNTHETIC_PRIVATE_NATIVE_ERROR/);
      assert.ok(!result.output.includes(token));
      await assert.rejects(readFile(join(directory, 'credentials.json')), { code: 'ENOENT' });
    } finally {
      await new Promise((done) => server.close(done));
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test('absent login and invalid metadata make no request without an environment token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rdc-ephemeral-auth-'));
  const token = `rdc_${'d'.repeat(43)}`;
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: 'fixture', email: 'ci@example.test', name: null }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const env = {
      RDC_TEST_CONFIG_DIR: directory,
      RDC_TEST_API_URL: endpoint,
      RDC_TOKEN: undefined,
      RDC_TEST_VAULT_FAILURE: 'constructor',
    };
    const result = await run(['whoami'], env);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /Not logged in/);
    await assert.rejects(readFile(join(directory, 'credentials.json')), { code: 'ENOENT' });
    assert.equal((await run(['logout'], env)).code, 1);
    assert.equal((await run(['whoami', '--api-url', 'https://attacker.example.test'], env)).code, 1);
    assert.equal(requests, 0);
    const { writeFile } = await import('node:fs/promises');
    const invalid = JSON.stringify({ invalid: true });
    await writeFile(join(directory, 'credentials.json'), invalid);
    const rejected = await run(['whoami'], { ...env, RDC_TOKEN: undefined });
    assert.equal(rejected.code, 1);
    assert.match(rejected.output, /credential storage/);
    assert.equal(requests, 0);
    assert.equal(await readFile(join(directory, 'credentials.json'), 'utf8'), invalid);
  } finally {
    await new Promise((done) => server.close(done));
    await rm(directory, { recursive: true, force: true });
  }
});
