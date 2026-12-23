import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const token = `rdc_${'d'.repeat(43)}`;
const serviceAccountToken = `rdcs_${'e'.repeat(43)}`;
const workspace = '11111111-1111-4111-8111-111111111111';
const group = '22222222-2222-4222-8222-222222222222';
const environment = '33333333-3333-4333-8333-333333333333';
const selection = ['--workspace', workspace, '--group', 'backend', '--environment', 'production'];
const main = resolve('dist/main.js');

const fixture = async (run) => {
  const directory = await mkdtemp(join(tmpdir(), 'rdc-env-auth-'));
  const requests = [];
  const state = { status: 200, body: {}, token };
  const server = createServer((req, res) => {
    requests.push({ path: req.url, method: req.method, authorization: req.headers.authorization });
    assert.equal(req.headers.authorization, `Bearer ${state.token}`);
    res.setHeader('Content-Type', 'application/json');
    if (state.status !== 200) {
      res.statusCode = state.status;
      res.setHeader('Location', `http://127.0.0.1:${server.address().port}/must-not-follow`);
      res.end(JSON.stringify(state.body));
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/v1/auth/profile') {
      res.end(JSON.stringify({ id: 'ci', email: 'ci@example.test', name: null }));
    } else if (url.pathname === '/v1/auth/logout') {
      res.end('{}');
    } else if (url.pathname === '/v1/envault/configuration') {
      let item = { id: workspace, name: 'Workspace' };
      if (url.searchParams.has('collectionId')) {
        item = { id: environment, name: 'production' };
      } else if (url.searchParams.has('workspaceId')) {
        item = { id: group, name: 'backend' };
      }
      res.end(JSON.stringify({ items: [item], nextCursor: null }));
    } else {
      assert.equal(url.pathname, `/v1/workspaces/${workspace}/envault/secrets/download`);
      assert.equal(req.method, 'POST');
      res.end(JSON.stringify({ secrets: { APP_VALUE: 'synthetic-value', RDC_TOKEN: 'reserved-fixture' } }));
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const invoke = (args, overrides) =>
    new Promise((done, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          new URL('./helpers/register-keyring.mjs', import.meta.url).href,
          '--import',
          new URL('./helpers/route-rdc-api-fixture.mjs', import.meta.url).href,
          main,
          ...args,
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            RDC_TEST_CONFIG_DIR: directory,
            RDC_TEST_API_URL: `http://127.0.0.1:${server.address().port}`,
            RDC_TEST_VAULT_FAILURE: 'constructor',
            RDC_TOKEN: token,
            RDC_API_URL: 'https://ignored.example.test',
            RDC_CONFIG_DIR: '/unused/ignored-override',
            ...overrides,
          },
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        for (const secret of [token, serviceAccountToken]) {
          assert.ok(!stdout.includes(secret));
          assert.ok(!stderr.includes(secret));
        }
        done({ code, stdout, stderr });
      });
    });
  try {
    await run({ directory, requests, state, invoke });
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(directory, { recursive: true, force: true });
  }
};

test('CLI whoami, configure, download and runtime use injected tokens without a vault', () =>
  fixture(async ({ directory, invoke, requests }) => {
    const whoami = await invoke(['whoami'], {});
    assert.equal(whoami.code, 0, whoami.stderr);
    assert.match(whoami.stdout, /ci@example.test/);
    assert.deepEqual(await readdir(directory), []);
    const direct = await invoke(['secret', 'download', ...selection, '--stdout', '--format', 'json'], {});
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(JSON.parse(direct.stdout).APP_VALUE, 'synthetic-value');
    assert.deepEqual(await readdir(directory), []);
    const configured = await invoke(['secret', 'configure', ...selection], {});
    assert.equal(configured.code, 0, configured.stderr);
    const runtime = await invoke(
      [
        'secret',
        'runtime',
        '--',
        process.execPath,
        '-e',
        'process.stdout.write(JSON.stringify({value:process.env.APP_VALUE,hasToken:"RDC_TOKEN" in process.env}));process.exit(7)',
      ],
      {},
    );
    assert.equal(runtime.code, 7, runtime.stderr);
    assert.deepEqual(JSON.parse(runtime.stdout), { value: 'synthetic-value', hasToken: false });
    assert.deepEqual(await readdir(directory), ['envault']);
    assert.ok(requests.length >= 4);
  }));

test('CLI rejects malformed tokens, endpoint changes and login before requests or credential access', () =>
  fixture(async ({ directory, invoke, requests }) => {
    for (const value of ['', 'invalid-sensitive-fixture', `${token}\n`]) {
      const result = await invoke(['whoami'], { RDC_TOKEN: value });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Invalid RDC_TOKEN/);
      assert.doesNotMatch(result.stderr, /invalid-sensitive-fixture/);
    }
    const wrongEndpoint = await invoke(['whoami', '--api-url', 'https://attacker.example.test'], {});
    assert.equal(wrongEndpoint.code, 1);
    assert.match(wrongEndpoint.stderr, /default RDC API/);
    for (const value of [token, '']) {
      const login = await invoke(['login', '--no-browser'], { RDC_TOKEN: value });
      assert.equal(login.code, 1);
      assert.match(login.stderr, /Unset it before running rdc login/);
    }
    assert.equal(requests.length, 0);
    assert.deepEqual(await readdir(directory), []);
  }));

for (const status of [200, 401, 503]) {
  test(`environment logout preserves existing storage with HTTP ${status}`, () =>
    fixture(async ({ directory, invoke, requests, state }) => {
      const file = join(directory, 'credentials.json');
      await writeFile(file, 'UNCHANGED_SYNTHETIC_METADATA');
      state.status = status;
      const result = await invoke(['logout'], {});
      assert.equal(result.code, status === 503 ? 1 : 0, result.stderr);
      assert.equal(await readFile(file, 'utf8'), 'UNCHANGED_SYNTHETIC_METADATA');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].path, '/v1/auth/logout');
      assert.equal(requests[0].method, 'POST');
      if (status === 503) {
        assert.equal(result.stdout, '');
        state.status = 200;
        assert.equal((await invoke(['logout'], {})).code, 0);
      } else {
        assert.match(result.stdout, /Unset RDC_TOKEN/);
      }
    }));
}

for (const status of [401, 403, 503, 307]) {
  test(`denied runtime does not start a child, follow redirects or fall back (HTTP ${status})`, () =>
    fixture(async ({ directory, invoke, requests, state }) => {
      await writeFile(join(directory, 'credentials.json'), 'UNCHANGED_SYNTHETIC_METADATA');
      state.status = status;
      state.body = { message: status === 403 ? 'ENVAULT_IP_NOT_ALLOWED' : token };
      const result = await invoke(
        ['secret', 'runtime', ...selection, '--', process.execPath, '-e', 'console.log("MUST_NOT_RUN")'],
        {},
      );
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.equal(requests.length, 1);
      if (status === 403) {
        assert.match(result.stderr, /IP address is not allowed/);
      }
      assert.equal(await readFile(join(directory, 'credentials.json'), 'utf8'), 'UNCHANGED_SYNTHETIC_METADATA');
    }));
}

test('service account tokens run secret download and runtime but no account or configure command', () =>
  fixture(async ({ directory, invoke, requests, state }) => {
    state.token = serviceAccountToken;
    const environment = { RDC_TOKEN: serviceAccountToken };
    const direct = await invoke(['secret', 'download', ...selection, '--stdout', '--format', 'json'], environment);
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(JSON.parse(direct.stdout).APP_VALUE, 'synthetic-value');
    const runtime = await invoke(
      ['secret', 'runtime', ...selection, '--', process.execPath, '-e', 'process.stdout.write(process.env.APP_VALUE)'],
      environment,
    );
    assert.equal(runtime.code, 0, runtime.stderr);
    assert.equal(runtime.stdout, 'synthetic-value');
    const downloads = requests.length;

    for (const args of [['whoami'], ['logout'], ['secret', 'configure', ...selection]]) {
      const result = await invoke(args, environment);
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /Service account tokens in RDC_TOKEN can only be used with rdc ce, rdc app deploy, rdc secret download/,
      );
    }
    assert.equal(requests.length, downloads);

    state.status = 403;
    state.body = { message: 'ENVAULT_APPROVAL_REQUIRED' };
    const protectedRun = await invoke(
      ['secret', 'runtime', ...selection, '--', process.execPath, '-e', 'console.log("MUST_NOT_RUN")'],
      environment,
    );
    assert.equal(protectedRun.code, 1);
    assert.equal(protectedRun.stdout, '');
    assert.match(protectedRun.stderr, /Service account tokens cannot request user approval/);
    assert.equal(requests.filter((request) => request.path.includes('/approvals')).length, 0);
    assert.deepEqual(await readdir(directory), []);
  }));
