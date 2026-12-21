import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const token = `rdc_${'f'.repeat(43)}`;
const workspace = '11111111-1111-4111-8111-111111111111';
const main = resolve('dist/main.js');
const projectFile = ({ environment }) =>
  `# shared selection\nsecret:\n  workspace: ${workspace}\n  group: backend\n  environment: ${environment}\n`;

const fixture = async (run) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rdc-project-file-')));
  const project = join(root, 'project');
  const downloads = [];
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    res.setHeader('Content-Type', 'application/json');
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/v1/envault/configuration') {
      let item = { id: workspace, name: 'Workspace' };
      if (url.searchParams.has('collectionId')) {
        item = { id: '33333333-3333-4333-8333-333333333333', name: 'production' };
      } else if (url.searchParams.has('workspaceId')) {
        item = { id: '22222222-2222-4222-8222-222222222222', name: 'backend' };
      }
      res.end(JSON.stringify({ items: [item], nextCursor: null }));
      return;
    }
    assert.equal(url.pathname, `/v1/workspaces/${workspace}/envault/secrets/download`);
    downloads.push(`${url.searchParams.get('group')}/${url.searchParams.get('environment')}`);
    res.end(JSON.stringify({ secrets: { APP_VALUE: 'synthetic-value' } }));
  });
  await mkdir(project);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const invoke = (args, cwd = project) =>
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
          cwd,
          env: {
            ...process.env,
            RDC_TEST_CONFIG_DIR: join(root, 'config'),
            RDC_TEST_API_URL: `http://127.0.0.1:${server.address().port}`,
            RDC_TEST_VAULT_FAILURE: 'constructor',
            RDC_TOKEN: token,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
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
      child.on('close', (code) => done({ code, stdout, stderr }));
    });
  try {
    await run({ root, project, invoke, downloads });
  } finally {
    await new Promise((done) => server.close(done));
    await rm(root, { recursive: true, force: true });
  }
};

test('init writes rdc.yaml, keeps other content and is confirmed for its author', () =>
  fixture(async ({ root, project, invoke, downloads }) => {
    const path = join(project, 'rdc.yaml');
    await writeFile(path, '# kept comment\nother:\n  key: value\n');

    const selection = ['--workspace', workspace, '--group', 'backend', '--environment', 'production'];
    const configured = await invoke(['init', ...selection]);
    assert.equal(configured.code, 0, configured.stderr);
    assert.equal(configured.stdout, '');
    assert.match(configured.stderr, /Saved the selection to .*rdc\.yaml/);

    const contents = await readFile(path, 'utf8');
    assert.match(contents, /# kept comment\nother:\n {2}key: value\n/);
    assert.match(
      contents,
      new RegExp(
        `secret:\\n {2}workspace: ${workspace} # Workspace\\n {2}group: backend\\n {2}environment: production\\n`,
      ),
    );
    assert.ok(!contents.includes(token));
    assert.deepEqual(await readdir(join(root, 'config')), ['trusted']);

    const status = JSON.parse((await invoke(['secret', 'status', '--json'])).stdout);
    assert.deepEqual(
      { source: status.source, path: status.path, environment: status.environment, trusted: status.trusted },
      { source: 'file', path, environment: 'production', trusted: true },
    );
    assert.match((await invoke(['secret', 'status'])).stdout, /environment +production +\S*rdc\.yaml/);

    const downloaded = await invoke(['secret', 'download', '--stdout']);
    assert.equal(downloaded.code, 0, downloaded.stderr);
    assert.deepEqual(downloads, ['backend/production']);

    const shadowed = await invoke(['secret', 'configure', ...selection]);
    assert.equal(shadowed.code, 1);
    assert.match(shadowed.stderr, /rdc\.yaml in this directory sets the selection\. Run rdc init/);
  }));

test('an rdc.yaml from elsewhere is not used until confirmed, and again after it changes', () =>
  fixture(async ({ project, invoke, downloads }) => {
    const path = join(project, 'rdc.yaml');
    const nested = join(project, 'packages', 'api');
    await mkdir(nested, { recursive: true });
    await writeFile(path, projectFile({ environment: 'production' }));

    const status = await invoke(['secret', 'status'], nested);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, /group +backend/);
    assert.match(status.stderr, /Not confirmed yet.*rdc init/);

    for (const args of [
      ['secret', 'download', '--stdout'],
      ['secret', 'run', '--', process.execPath, '-e', ''],
      ['secret', 'list'],
    ]) {
      const refused = await invoke(args, nested);
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /rdc\.yaml is new or changed\. Review it, then run rdc init/);
    }
    assert.deepEqual(downloads, []);

    const explicit = await invoke(
      ['secret', 'download', '--stdout', '--workspace', workspace, '--group', 'worker', '--environment', 'develop'],
      nested,
    );
    assert.equal(explicit.code, 0, explicit.stderr);
    assert.deepEqual(downloads, ['worker/develop']);

    const unconfirmed = await invoke(['init'], nested);
    assert.equal(unconfirmed.code, 1);
    assert.match(unconfirmed.stderr, /environment +production[\s\S]*pass --yes/);

    const trusted = await invoke(['init', '--yes'], nested);
    assert.equal(trusted.code, 0, trusted.stderr);
    assert.equal((await invoke(['secret', 'download', '--stdout'], nested)).code, 0);
    assert.deepEqual(downloads, ['worker/develop', 'backend/production']);

    await writeFile(path, projectFile({ environment: 'develop' }));
    assert.equal((await invoke(['secret', 'download', '--stdout'], nested)).code, 1);
    assert.equal(downloads.length, 2);

    const changed = await invoke(
      ['init', '--workspace', workspace, '--group', 'backend', '--environment', 'production'],
      nested,
    );
    assert.equal(changed.code, 0, changed.stderr);
    assert.match(await readFile(path, 'utf8'), /# shared selection\n[\s\S]*environment: production\n/);
    await assert.rejects(readFile(join(nested, 'rdc.yaml')), { code: 'ENOENT' });
    assert.equal((await invoke(['secret', 'download', '--stdout'], nested)).code, 0);
  }));

test('the nearest directory wins and an invalid rdc.yaml is reported with its path', () =>
  fixture(async ({ project, invoke }) => {
    const nested = join(project, 'packages', 'api');
    await mkdir(nested, { recursive: true });
    await writeFile(join(project, 'rdc.yaml'), projectFile({ environment: 'production' }));

    const selection = ['--workspace', workspace, '--group', 'backend', '--environment', 'production'];
    assert.equal((await invoke(['secret', 'configure', ...selection], nested)).code, 0);
    const status = JSON.parse((await invoke(['secret', 'status', '--json'], nested)).stdout);
    assert.deepEqual({ source: status.source, directory: status.directory }, { source: 'saved', directory: nested });

    await writeFile(join(project, 'rdc.yaml'), 'secret:\n  workspace: not-a-uuid\n');
    const invalid = await invoke(['secret', 'status']);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /Invalid .*rdc\.yaml\. Set secret\.workspace/);

    await writeFile(join(project, 'rdc.yaml'), `# ${'x'.repeat(70_000)}\n`);
    assert.match((await invoke(['secret', 'status'])).stderr, /rdc\.yaml is too large/);

    await writeFile(join(project, 'rdc.yaml'), 'other: true\n');
    assert.match((await invoke(['secret', 'status'])).stderr, /No Envault selection/);
  }));
