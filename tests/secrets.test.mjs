// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal values must not be expanded.
import './helpers/register-keyring.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseEnv } from 'node:util';

const { saveCredentials } = await import('../dist/config.js');
const { formatSecrets } = await import('../dist/secret-download.js');

const main = resolve('dist/main.js');
const workspace = '11111111-1111-4111-8111-111111111111';
const group = '22222222-2222-4222-8222-222222222222';
const environment = '33333333-3333-4333-8333-333333333333';

test('dotenv serialization preserves supported values and rejects lossy values', () => {
  const secrets = { EMPTY: '', MULTI: 'a\nb', LITERAL: '${HOME}\\n', QUOTE: 'a"b', SCRIPT: '$(touch no)' };
  assert.deepEqual({ ...parseEnv(formatSecrets({ secrets, format: 'dotenv' })) }, secrets);
  assert.throws(() => formatSecrets({ secrets: { VALUE: 'all\'"`quotes' }, format: 'dotenv' }), /--format json/);
  assert.deepEqual(JSON.parse(formatSecrets({ secrets: { VALUE: 'all\'"`quotes' }, format: 'json' })), {
    VALUE: 'all\'"`quotes',
  });
});

test('configure, download, safe replacement and runtime work through Developer API', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rdc-cli-secrets-'));
  const configDirectory = join(directory, 'credentials');
  const secret = 'synthetic-$literal-"value';
  let denied = false;
  let empty = false;
  let denialBody = JSON.stringify({ message: secret });
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    assert.match(req.headers.authorization, /^Bearer rdc_/);
    res.setHeader('Content-Type', 'application/json');
    if (denied) {
      res.writeHead(403);
      res.end(denialBody);
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/v1/envault/configuration') {
      const item = url.searchParams.has('collectionId')
        ? { id: environment, name: 'develop' }
        : url.searchParams.has('workspaceId')
          ? { id: group, name: 'backend' }
          : { id: workspace, name: 'Workspace' };
      res.end(JSON.stringify({ items: [item], nextCursor: null }));
      return;
    }
    assert.equal(req.method, 'POST');
    assert.ok(['backend', 'worker'].includes(url.searchParams.get('group')));
    res.end(
      JSON.stringify({
        secrets: {
          ...(empty ? {} : { TOKEN: secret }),
          ENVAULT_GROUP: url.searchParams.get('group'),
          ENVAULT_ENVIRONMENT: url.searchParams.get('environment'),
        },
      }),
    );
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const run = (args, terminate = false) =>
    new Promise((resolveRun, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          new URL('./helpers/register-keyring.mjs', import.meta.url).href,
          main,
          '--api-url',
          endpoint,
          ...args,
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            RDC_TOKEN: undefined,
            RDC_TEST_API_URL: endpoint,
            RDC_TEST_CONFIG_DIR: configDirectory,
            TOKEN: 'old',
            ENVAULT_GROUP: 'parent-group',
            ENVAULT_ENVIRONMENT: 'parent-environment',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => {
        stdout += data;
        if (terminate && stdout.includes('READY')) {
          child.kill('SIGTERM');
        }
      });
      child.stderr.on('data', (data) => {
        stderr += data;
      });
      child.on('error', reject);
      child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    });
  try {
    const previousConfigDirectory = process.env.RDC_TEST_CONFIG_DIR;
    process.env.RDC_TEST_CONFIG_DIR = configDirectory;
    try {
      await saveCredentials({
        apiUrl: endpoint,
        token: `rdc_${'a'.repeat(43)}`,
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
    } finally {
      if (previousConfigDirectory === undefined) {
        delete process.env.RDC_TEST_CONFIG_DIR;
      } else {
        process.env.RDC_TEST_CONFIG_DIR = previousConfigDirectory;
      }
    }
    const unconfigured = await run(['secret', 'status']);
    assert.equal(unconfigured.code, 1);
    assert.match(unconfigured.stderr, /No Envault selection.*Run rdc secret configure\./);
    const configured = await run([
      'secret',
      'configure',
      '--workspace',
      workspace,
      '--group',
      'backend',
      '--environment',
      'develop',
    ]);
    assert.equal(configured.code, 0, configured.stderr);
    assert.equal(configured.stdout, '');
    assert.match(configured.stderr, new RegExp(`workspace +Workspace \\(${workspace}\\)`));
    const selections = await readdir(join(configDirectory, 'envault'));
    assert.equal(selections.length, 1);
    assert.ok(!(await readFile(join(configDirectory, 'envault', selections[0]), 'utf8')).includes(secret));
    await assert.rejects(stat(join(directory, '.rdc')), { code: 'ENOENT' });
    const status = await run(['secret', 'status']);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /^NAME +VALUE +SCOPE\n/);
    assert.match(status.stdout, new RegExp(`workspace +${workspace} +\\S`));
    assert.match(status.stdout, /group +backend +\S[\s\S]*environment +develop +\S/);
    const statusJson = JSON.parse((await run(['secret', 'status', '--json'])).stdout);
    assert.deepEqual(
      { workspace: statusJson.workspace, group: statusJson.group, environment: statusJson.environment },
      { workspace, group: 'backend', environment: 'develop' },
    );
    assert.equal(statusJson.directory, await realpath(directory));
    const fileless = await run([
      'secret',
      'runtime',
      '--',
      process.execPath,
      '-e',
      'process.stdout.write(process.env.TOKEN)',
    ]);
    assert.equal(fileless.code, 0);
    assert.equal(fileless.stdout, secret);
    assert.equal((await readdir(directory)).includes('.env'), false);
    const downloaded = await run(['secret', 'download']);
    assert.equal(downloaded.code, 0, downloaded.stderr);
    assert.equal(downloaded.stdout, '');
    assert.ok(!downloaded.stderr.includes(secret));
    assert.deepEqual(
      { ...parseEnv(await readFile(join(directory, '.env'), 'utf8')) },
      {
        TOKEN: secret,
        ENVAULT_GROUP: 'backend',
        ENVAULT_ENVIRONMENT: 'develop',
      },
    );
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(directory, '.env'))).mode & 0o777, 0o600);
    }
    assert.equal((await run(['secret', 'download'])).code, 1);
    assert.equal((await run(['secrets', 'download', '--force'])).code, 0);
    const child = await run([
      'secret',
      'runtime',
      '--',
      process.execPath,
      '-e',
      'process.stdout.write(process.env.TOKEN);process.exit(7)',
    ]);
    assert.equal(child.code, 7);
    assert.equal(child.stdout, secret);
    assert.equal(child.stderr, '');
    const json = await run(['envault', 'download', '--stdout', '--format', 'json']);
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), {
      TOKEN: secret,
      ENVAULT_GROUP: 'backend',
      ENVAULT_ENVIRONMENT: 'develop',
    });
    const runtimeContext = await run([
      'secret',
      'runtime',
      '--environment',
      'production',
      '--',
      process.execPath,
      '-e',
      'process.stdout.write(JSON.stringify([process.env.ENVAULT_GROUP, process.env.ENVAULT_ENVIRONMENT]))',
    ]);
    assert.equal(runtimeContext.code, 0, runtimeContext.stderr);
    assert.deepEqual(JSON.parse(runtimeContext.stdout), ['backend', 'production']);
    const override = await run(['secret', 'download', '--group', 'worker', '--environment', 'staging', '--stdout']);
    assert.equal(override.code, 0, override.stderr);
    assert.deepEqual(
      { ...parseEnv(override.stdout) },
      {
        TOKEN: secret,
        ENVAULT_GROUP: 'worker',
        ENVAULT_ENVIRONMENT: 'staging',
      },
    );
    assert.ok(requests.some((path) => path.includes('group=worker&environment=staging')));
    const jsonFile = await run(['secret', 'download', '--format', 'json', '--output', 'context.json']);
    assert.equal(jsonFile.code, 0, jsonFile.stderr);
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'context.json'), 'utf8')), {
      TOKEN: secret,
      ENVAULT_GROUP: 'backend',
      ENVAULT_ENVIRONMENT: 'develop',
    });
    empty = true;
    const emptyDownload = await run(['secret', 'download', '--stdout', '--format', 'json']);
    assert.equal(emptyDownload.code, 0, emptyDownload.stderr);
    assert.deepEqual(JSON.parse(emptyDownload.stdout), { ENVAULT_GROUP: 'backend', ENVAULT_ENVIRONMENT: 'develop' });
    empty = false;
    const interrupted = await run(
      ['secret', 'runtime', '--', process.execPath, '-e', 'process.stdout.write("READY");setInterval(() => {}, 1000)'],
      true,
    );
    assert.equal(interrupted.code, 143);
    denied = true;
    const deniedDownload = await run(['secret', 'download', '--output', 'denied.env']);
    assert.equal(deniedDownload.code, 1);
    assert.equal(deniedDownload.stdout, '');
    await assert.rejects(stat(join(directory, 'denied.env')), { code: 'ENOENT' });
    const deniedStdout = await run(['secret', 'download', '--stdout', '--format', 'json']);
    assert.equal(deniedStdout.code, 1);
    assert.equal(deniedStdout.stdout, '');
    const failed = await run(['secret', 'runtime', '--', process.execPath, '-e', 'console.log("MUST_NOT_RUN")']);
    assert.equal(failed.code, 1);
    assert.equal(failed.stdout, '');
    assert.ok(!failed.stderr.includes(secret));
    for (const [body, message] of [
      [
        JSON.stringify({ message: 'ENVAULT_IP_NOT_ALLOWED' }),
        'Your IP address is not allowed to access this environment. Contact your workspace administrator.',
      ],
      [
        JSON.stringify({ message: 'ENVAULT_CLIENT_IP_UNVERIFIED' }),
        'Unable to verify your IP address. Contact your administrator.',
      ],
      [
        JSON.stringify({ message: 'ENVAULT_APPROVAL_REQUIRED' }),
        'backend/develop has protection rules and requires your approval. Run the command in an interactive terminal.',
      ],
      [
        JSON.stringify({ message: 'ENVAULT_APPROVAL_INVALID' }),
        'The approval is invalid, expired or already used. Run the command again.',
      ],
      [
        '<html>private upstream failure</html>',
        'Secret request failed (HTTP 403). Check login, scope and Envault permissions.',
      ],
      [
        JSON.stringify({ message: ['ENVAULT_IP_NOT_ALLOWED'] }),
        'Secret request failed (HTTP 403). Check login, scope and Envault permissions.',
      ],
    ]) {
      denialBody = body;
      const result = await run(['secret', 'runtime', '--', process.execPath, '-e', 'console.log("MUST_NOT_RUN")']);
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.ok(result.stderr.includes(message), result.stderr);
      assert.ok(!result.stderr.includes('private upstream failure'));
    }
    assert.equal(
      requests.some((path) => path.includes('/envault/approvals')),
      false,
    );
    assert.equal(
      (await readdir(directory)).some((name) => name.endsWith('.tmp')),
      false,
    );
    assert.ok(requests.length > 3);
  } finally {
    await new Promise((done) => server.close(done));
    await rm(directory, { recursive: true, force: true });
  }
});
