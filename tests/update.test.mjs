import './helpers/register-keyring.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const { isOlderVersion } = await import('../dist/update-version.js');
const { classifyInstallPath, installCommand } = await import('../dist/update-install.js');
const { createUpdateCheck } = await import('../dist/update-check.js');

const realFetch = globalThis.fetch;
const realError = console.error;
const printed = [];
const requests = [];
const answer = { status: 200, body: { latestVersion: '99.0.0', minimumVersion: null } };

beforeEach(async () => {
  process.env.RDC_TEST_CONFIG_DIR = await mkdtemp(join(tmpdir(), 'rdc-cli-update-'));
  printed.length = 0;
  requests.length = 0;
  answer.status = 200;
  answer.body = { latestVersion: '99.0.0', minimumVersion: null };
  console.error = (line) => printed.push(line);
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  console.error = realError;
  await rm(process.env.RDC_TEST_CONFIG_DIR, { recursive: true, force: true });
});

const runCommand = async ({ commandName, isOutputTerminal, environment }) => {
  const check = createUpdateCheck({
    signal: new AbortController().signal,
    isOutputTerminal,
    isInputTerminal: false,
    environment,
  });
  await check.announce({ commandName });
  await check.settle();
};

const terminal = { commandName: 'whoami', isOutputTerminal: true, environment: {} };
const statePath = () => join(process.env.RDC_TEST_CONFIG_DIR, 'update-check.json');
const readState = async () => JSON.parse(await readFile(statePath(), 'utf8'));

test('compares release versions and treats a prerelease as older than its release', () => {
  const older = [
    ['0.0.6', '0.0.7'],
    ['0.9.9', '1.0.0'],
    ['1.2.0-beta.1', '1.2.0'],
    ['1.9.0', '1.10.0'],
  ];
  const notOlder = [
    ['0.0.6', '0.0.6'],
    ['0.0.6', '0.0.5'],
    ['2.0.0-beta.1', '1.9.9'],
    ['not-a-version', '1.0.0'],
    ['1.0.0', '1.0.1; rm -rf /'],
  ];

  for (const [current, target] of older) {
    assert.equal(isOlderVersion({ current, target }), true, `${current} < ${target}`);
  }
  for (const [current, target] of notOlder) {
    assert.equal(isOlderVersion({ current, target }), false, `${current} !< ${target}`);
  }
});

test('recognises the package manager from the install location and refuses temporary runs', () => {
  const npmGlobalPackagePath = '/opt/homebrew/lib/node_modules/@redredgroup/rdc-cli';
  const cases = [
    [npmGlobalPackagePath, 'npm'],
    ['/Users/a/Library/pnpm/global/5/.pnpm/@redredgroup+rdc-cli@0.0.6/node_modules/@redredgroup/rdc-cli', 'pnpm'],
    ['C:\\Users\\a\\AppData\\Local\\pnpm\\global\\5\\node_modules\\@redredgroup\\rdc-cli', 'pnpm'],
    ['/home/a/.config/yarn/global/node_modules/@redredgroup/rdc-cli', 'yarn'],
    ['C:\\Users\\a\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\@redredgroup\\rdc-cli', 'yarn'],
    ['/home/a/.bun/install/global/node_modules/@redredgroup/rdc-cli', 'bun'],
    ['/home/a/.npm/_npx/3f2a/node_modules/@redredgroup/rdc-cli', null],
    ['/home/a/.cache/pnpm/dlx/abc/node_modules/@redredgroup/rdc-cli', null],
    ['/home/a/project/node_modules/@redredgroup/rdc-cli', null],
  ];

  for (const [packagePath, installer] of cases) {
    assert.equal(classifyInstallPath({ packagePath, npmGlobalPackagePath }), installer, packagePath);
  }
  assert.equal(classifyInstallPath({ packagePath: npmGlobalPackagePath, npmGlobalPackagePath: null }), null);
});

test('builds a fixed install command and rejects anything but a release version', () => {
  assert.deepEqual(installCommand({ installer: 'pnpm', version: '1.2.3' }), {
    command: 'pnpm',
    args: ['add', '--global', '@redredgroup/rdc-cli@1.2.3'],
  });
  assert.deepEqual(installCommand({ installer: 'yarn', version: '1.2.3' }).args.slice(0, 2), ['global', 'add']);

  for (const version of ['1.2.3 && echo x', '1.2.3-beta.1', 'latest', '']) {
    assert.throws(() => installCommand({ installer: 'npm', version }), /Unexpected version/);
  }
});

test('does nothing outside a terminal, in CI, when turned off, or for update and completion', async () => {
  await runCommand({ ...terminal, isOutputTerminal: false });
  await runCommand({ ...terminal, environment: { CI: 'true' } });
  await runCommand({ ...terminal, environment: { RDC_NO_UPDATE_CHECK: '1' } });
  await runCommand({ ...terminal, commandName: 'update' });
  await runCommand({ ...terminal, commandName: 'completion' });

  assert.deepEqual(requests, []);
  assert.deepEqual(printed, []);
});

test('checks once a day and announces a newer release once a day', async () => {
  await runCommand(terminal);
  assert.deepEqual(requests, ['https://developer-api.redredgroup.com/v1/cli/version']);
  assert.deepEqual(printed, []);
  assert.equal((await readState()).latestVersion, '99.0.0');

  await runCommand(terminal);
  assert.equal(printed.length, 1);
  assert.match(printed[0], /^Update available: rdc \S+ -> 99\.0\.0\. Run rdc update/);

  await runCommand(terminal);
  assert.equal(printed.length, 1);
  assert.equal(requests.length, 1);

  const state = await readState();
  const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  await writeFile(statePath(), JSON.stringify({ ...state, checkedAt: yesterday, notifiedAt: yesterday }));
  await runCommand(terminal);
  assert.equal(printed.length, 2);
  assert.equal(requests.length, 2);
  assert.notEqual((await readState()).notifiedAt, yesterday);
});

test('announces an unsupported version on every run', async () => {
  answer.body = { latestVersion: '99.0.0', minimumVersion: '98.0.0' };
  await runCommand(terminal);
  await runCommand(terminal);
  await runCommand(terminal);

  assert.equal(printed.length, 2);
  assert.match(printed[1], /is no longer supported\. Run rdc update to install 99\.0\.0\./);
});

test('stays silent when this version is current or the check fails or answers something unexpected', async () => {
  answer.body = { latestVersion: '0.0.1', minimumVersion: null };
  await runCommand(terminal);
  await runCommand(terminal);
  assert.deepEqual(printed, []);

  await rm(statePath());
  for (const failure of [
    { status: 503, body: { message: 'CLI_VERSION_UNAVAILABLE' } },
    { status: 200, body: { latestVersion: '99.0.0 && echo x', minimumVersion: null } },
  ]) {
    Object.assign(answer, failure);
    await runCommand(terminal);
    await runCommand(terminal);
  }
  assert.deepEqual(printed, []);
  await assert.rejects(readFile(statePath()), { code: 'ENOENT' });
});

const runUpdate = async ({ status, body }) => {
  const directory = await mkdtemp(join(tmpdir(), 'rdc-cli-update-'));
  const server = createServer((_request, response) => {
    response.statusCode = status;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const child = spawn(
      process.execPath,
      [
        '--import',
        new URL('./helpers/register-keyring.mjs', import.meta.url).href,
        '--import',
        new URL('./helpers/route-rdc-api-fixture.mjs', import.meta.url).href,
        'dist/main.js',
        'update',
      ],
      {
        env: {
          ...process.env,
          RDC_TEST_CONFIG_DIR: directory,
          RDC_TEST_API_URL: `http://127.0.0.1:${server.address().port}`,
        },
      },
    );
    const output = { text: '' };
    child.stdout.on('data', (data) => {
      output.text += data;
    });
    child.stderr.on('data', (data) => {
      output.text += data;
    });
    const code = await new Promise((resolve) => child.on('exit', resolve));

    return { code, output: output.text };
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
};

test('rdc version prints the same version as --version', async () => {
  const run = (args) => spawnSync(process.execPath, ['dist/main.js', ...args], { encoding: 'utf8' });
  const version = run(['version']);

  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^\d+\.\d+\.\d+\S*\n$/);
  assert.equal(version.stdout, run(['--version']).stdout);
});

test('rdc update reports an up-to-date version and fails clearly when the check is unavailable', async () => {
  const current = await runUpdate({ status: 200, body: { latestVersion: '0.0.1', minimumVersion: null } });
  assert.equal(current.code, 0, current.output);
  assert.match(current.output, /is up to date\./);

  const unavailable = await runUpdate({ status: 503, body: { message: 'CLI_VERSION_UNAVAILABLE' } });
  assert.equal(unavailable.code, 1);
  assert.match(unavailable.output, /Unable to check for updates \(HTTP 503\)\./);
});
