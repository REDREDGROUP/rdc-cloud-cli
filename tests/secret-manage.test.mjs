import './helpers/register-keyring.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const { saveCredentials } = await import('../dist/config.js');

const main = resolve('dist/main.js');
const workspace = '11111111-1111-4111-8111-111111111111';
const cursor = '22222222-2222-4222-8222-222222222222';
const selection = ['--workspace', workspace, '--group', 'backend', '--environment', 'production'];

const startFixture = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rdc-cli-secret-manage-'));
  const configDirectory = join(directory, 'credentials');
  const requests = [];
  const responses = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: new URL(req.url, 'http://localhost'),
        body,
        authorization: req.headers.authorization,
      });
      const next = responses.shift() ?? { status: 500, body: {} };
      res.writeHead(next.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(next.body));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  const previousConfigDirectory = process.env.RDC_TEST_CONFIG_DIR;
  process.env.RDC_TEST_CONFIG_DIR = configDirectory;
  try {
    await saveCredentials({ apiUrl: endpoint, token: `rdc_${'a'.repeat(43)}`, expiresAt: '2099-01-01T00:00:00.000Z' });
  } finally {
    if (previousConfigDirectory === undefined) {
      delete process.env.RDC_TEST_CONFIG_DIR;
    } else {
      process.env.RDC_TEST_CONFIG_DIR = previousConfigDirectory;
    }
  }

  const run = (args, { input, token } = {}) =>
    new Promise((resolveRun, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          new URL('./helpers/register-keyring.mjs', import.meta.url).href,
          main,
          ...(token ? [] : ['--api-url', endpoint]),
          ...args,
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            RDC_TOKEN: token,
            RDC_TEST_API_URL: endpoint,
            RDC_TEST_CONFIG_DIR: configDirectory,
            RDC_NO_UPDATE_CHECK: '1',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => {
        stdout += data;
      });
      child.stderr.on('data', (data) => {
        stderr += data;
      });
      child.on('error', reject);
      child.on('close', (code) => resolveRun({ code, stdout, stderr }));
      child.stdin.end(input ?? '');
    });

  const close = async () => {
    await new Promise((done) => server.close(done));
    await rm(directory, { recursive: true, force: true });
  };

  return { directory, requests, responses, run, close };
};

test('secret list prints key names across pages without values', async () => {
  const fixture = await startFixture();
  try {
    const item = (name, inheritedFrom) => ({
      name,
      description: null,
      visibility: 'MASKED',
      revision: 1,
      inheritedFrom,
      updatedAt: '2026-12-10T00:00:00.000Z',
    });
    fixture.responses.push(
      { status: 200, body: { items: [item('API_URL', null)], nextCursor: cursor } },
      { status: 200, body: { items: [item('PAYMENTS_TOKEN', 'common/production')], nextCursor: null } },
    );

    const result = await fixture.run(['secret', 'list', ...selection]);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'API_URL\nPAYMENTS_TOKEN  (inherited from common/production)\n');
    assert.equal(fixture.requests.length, 2);
    assert.equal(fixture.requests[0].method, 'GET');
    assert.equal(fixture.requests[0].url.pathname, `/v1/workspaces/${workspace}/envault/secrets`);
    assert.deepEqual(Object.fromEntries(fixture.requests[0].url.searchParams), {
      scope: 'application',
      group: 'backend',
      environment: 'production',
    });
    assert.equal(fixture.requests[1].url.searchParams.get('cursor'), cursor);
  } finally {
    await fixture.close();
  }
});

test('secret commands name the missing permission and report requests with --debug', async () => {
  const fixture = await startFixture();
  try {
    fixture.responses.push({
      status: 403,
      body: {
        message: 'IAM_PERMISSION_DENIED',
        requiredPermission: 'envault.secrets.read',
        suggestedRoles: ['roles/envault.viewer', 'roles/viewer'],
      },
    });

    const result = await fixture.run(['--debug', 'secret', 'list', ...selection]);

    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(
      result.stderr,
      /You do not have the Envault permission for this action\. Ask a workspace administrator\. Missing permission: envault\.secrets\.read\. Roles that include it, narrowest first: roles\/envault\.viewer, roles\/viewer\./,
    );
    assert.match(result.stderr, new RegExp(`rdc debug: GET /v1/workspaces/${workspace}/envault/secrets -> 403`));
    assert.doesNotMatch(result.stderr, /rdc_a|group=backend/);
  } finally {
    await fixture.close();
  }
});

test('secret set reads the value from standard input and prints only key names', async () => {
  const fixture = await startFixture();
  try {
    const value = 'synthetic-"value"-$HOME';
    fixture.responses.push({ status: 200, body: { created: ['API_URL'], updated: [] } });

    const result = await fixture.run(['secret', 'set', 'API_URL', '--description', 'Base URL', ...selection], {
      input: `${value}\n`,
    });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'Created API_URL\n');
    assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value));
    assert.equal(fixture.requests[0].method, 'PUT');
    assert.deepEqual(JSON.parse(fixture.requests[0].body), {
      secrets: [{ name: 'API_URL', value, description: 'Base URL' }],
    });
  } finally {
    await fixture.close();
  }
});

test('secret set --from-file sends every dotenv key to workspace defaults', async () => {
  const fixture = await startFixture();
  try {
    await writeFile(join(fixture.directory, '.env.defaults'), 'LOG_LEVEL=info\nMULTI="a\\nb"\n');
    fixture.responses.push({ status: 200, body: { created: ['MULTI'], updated: ['LOG_LEVEL'] } });

    const result = await fixture.run([
      'secret',
      'set',
      '--from-file',
      '.env.defaults',
      '--scope',
      'workspace-defaults',
      '--workspace',
      workspace,
      '--json',
    ]);

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { created: ['MULTI'], updated: ['LOG_LEVEL'] });
    assert.deepEqual(Object.fromEntries(fixture.requests[0].url.searchParams), { scope: 'workspace-defaults' });
    assert.deepEqual(JSON.parse(fixture.requests[0].body), {
      secrets: [
        { name: 'LOG_LEVEL', value: 'info' },
        { name: 'MULTI', value: 'a\nb' },
      ],
    });
  } finally {
    await fixture.close();
  }
});

test('secret set rejects invalid input before any request', async () => {
  const fixture = await startFixture();
  try {
    const cases = [
      [['secret', 'set', 'api_url', ...selection], /Invalid key/],
      [['secret', 'set', 'API_URL', '--from-file', '.env', ...selection], /either a key or --from-file/],
      [['secret', 'set', ...selection], /Specify a key/],
      [
        ['secret', 'set', 'A', '--scope', 'workspace-defaults', '--workspace', workspace, '--group', 'backend'],
        /no group or environment/,
      ],
      [['secret', 'set', 'A', '--workspace', workspace], /--group and --environment/],
    ];

    for (const [args, message] of cases) {
      const result = await fixture.run(args, { input: 'value' });
      assert.equal(result.code, 1, args.join(' '));
      assert.match(result.stderr, message);
    }

    const empty = await fixture.run(['secret', 'set', 'API_URL', ...selection], { input: '' });
    assert.equal(empty.code, 1);
    assert.match(empty.stderr, /No value for API_URL on standard input/);

    assert.equal(fixture.requests.length, 0);
  } finally {
    await fixture.close();
  }
});

test('secret set explains conflicts and refuses service account tokens', async () => {
  const fixture = await startFixture();
  try {
    fixture.responses.push({ status: 409, body: { message: 'SECRET_REVISION_CONFLICT' } });

    const conflict = await fixture.run(['secret', 'set', 'API_URL', ...selection], { input: 'value' });
    const serviceAccount = await fixture.run(['secret', 'set', 'API_URL', ...selection], {
      input: 'value',
      token: `rdcs_${'s'.repeat(43)}`,
    });

    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, /Another change updated one of these keys/);
    assert.equal(serviceAccount.code, 1);
    assert.match(serviceAccount.stderr, /Service account tokens/);
    assert.equal(fixture.requests.length, 1);
  } finally {
    await fixture.close();
  }
});

test('secret history, delete, restore and rollback call the Developer API', async () => {
  const fixture = await startFixture();
  try {
    const changeId = '44444444-4444-4444-8444-444444444444';
    fixture.responses.push(
      {
        status: 200,
        body: {
          items: [
            {
              id: changeId,
              kind: 'SAVE',
              source: 'MCP',
              actor: { id: '55555555-5555-4555-8555-555555555555', name: 'Fixture', email: 'fixture@example.test' },
              revertedChangeId: null,
              secrets: [
                { name: 'API_URL', previousName: null, action: 'UPDATE', revision: 2 },
                { name: 'NEW_NAME', previousName: 'OLD_NAME', action: 'UPDATE', revision: 3 },
              ],
              createdAt: '2026-12-10T00:00:00.000Z',
            },
          ],
          nextCursor: null,
        },
      },
      { status: 200, body: { deleted: ['API_URL'], changeId } },
      { status: 200, body: { restored: ['API_URL'], changeId } },
      { status: 200, body: { changeId } },
    );

    const history = await fixture.run(['secret', 'history', ...selection, '--limit', '5']);
    const unconfirmed = await fixture.run(['secret', 'delete', 'API_URL', ...selection]);
    const deleted = await fixture.run(['secret', 'delete', 'API_URL', ...selection, '--yes']);
    const restored = await fixture.run(['secret', 'restore', 'API_URL', ...selection]);
    const rolledBack = await fixture.run(['secret', 'rollback', changeId, ...selection, '--yes', '--json']);
    const invalid = await fixture.run(['secret', 'rollback', 'not-a-change', ...selection, '--yes']);

    assert.equal(history.code, 0, history.stderr);
    assert.match(history.stdout, /save via mcp by fixture@example\.test/);
    assert.match(history.stdout, /API_URL \(update\)/);
    assert.match(history.stdout, /OLD_NAME -> NEW_NAME \(update\)/);
    assert.equal(fixture.requests[0].url.pathname, `/v1/workspaces/${workspace}/envault/secrets/changes`);
    assert.equal(fixture.requests[0].url.searchParams.get('limit'), '5');
    assert.equal(unconfirmed.code, 1);
    assert.match(unconfirmed.stderr, /Pass --yes/);
    assert.equal(deleted.stdout, 'Deleted API_URL\n');
    assert.equal(fixture.requests[1].method, 'POST');
    assert.equal(fixture.requests[1].url.pathname, `/v1/workspaces/${workspace}/envault/secrets/delete`);
    assert.deepEqual(JSON.parse(fixture.requests[1].body), { names: ['API_URL'] });
    assert.equal(restored.stdout, 'Restored API_URL\n');
    assert.equal(fixture.requests[2].url.pathname, `/v1/workspaces/${workspace}/envault/secrets/restore`);
    assert.deepEqual(JSON.parse(rolledBack.stdout), { changeId });
    assert.equal(
      fixture.requests[3].url.pathname,
      `/v1/workspaces/${workspace}/envault/secrets/changes/${changeId}/rollback`,
    );
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /change ID/);
    assert.equal(fixture.requests.length, 4);
  } finally {
    await fixture.close();
  }
});
