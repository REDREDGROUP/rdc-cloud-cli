import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { DEFAULT_API_URL } from '../dist/api-endpoint.js';
import { getConfigDirectory } from '../dist/config-directory.js';

test('default API and directory ignore environment overrides', () => {
  const previous = process.env.RDC_CONFIG_DIR;
  process.env.RDC_CONFIG_DIR = '/unused/synthetic/override';
  try {
    assert.equal(getConfigDirectory(), join(homedir(), '.rdc'));
    assert.equal(DEFAULT_API_URL, 'https://developer-api.redredgroup.com');
  } finally {
    if (previous === undefined) {
      delete process.env.RDC_CONFIG_DIR;
    } else {
      process.env.RDC_CONFIG_DIR = previous;
    }
  }
});

test('login without API options requests the built-in endpoint without a live network call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rdc-default-api-'));
  try {
    const env = {
      ...process.env,
      RDC_TOKEN: undefined,
      RDC_API_URL: 'https://ignored.example.test',
      RDC_TEST_CONFIG_DIR: root,
    };
    delete env.RDC_TEST_API_URL;
    const interceptor = `globalThis.fetch = async (url) => { throw new Error('REQUEST_URL=' + url); };`;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        new URL('./helpers/register-keyring.mjs', import.meta.url).href,
        '--import',
        `data:text/javascript,${encodeURIComponent(interceptor)}`,
        resolve('dist/main.js'),
        'login',
        '--no-browser',
      ],
      { env, encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /REQUEST_URL=https:\/\/developer-api\.redredgroup\.com\/v1\/auth\/device\/authorize/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Envault selections use canonical nearest ancestors, stay independent and fail closed on corruption', async () => {
  await import('./helpers/register-keyring.mjs');
  const { readSecretConfiguration, saveSecretConfiguration } = await import('../dist/secret-configuration.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rdc-scopes-')));
  const previousDirectory = process.cwd();
  const previousConfig = process.env.RDC_TEST_CONFIG_DIR;
  const project = join(root, 'project');
  const child = join(project, 'service');
  const sibling = join(root, 'project-other');
  const storage = join(root, 'config');
  const selection = {
    apiUrl: DEFAULT_API_URL,
    workspace: '11111111-1111-4111-8111-111111111111',
    group: 'backend',
    environment: 'develop',
  };
  const signal = new AbortController().signal;
  try {
    await mkdir(child, { recursive: true });
    await mkdir(sibling);
    process.env.RDC_TEST_CONFIG_DIR = storage;
    process.chdir(project);
    assert.equal(await readSecretConfiguration(), null);
    await saveSecretConfiguration({ selection, signal });
    await assert.rejects(stat(join(project, '.rdc')), { code: 'ENOENT' });
    process.chdir(child);
    assert.equal((await readSecretConfiguration()).directory, project);
    await saveSecretConfiguration({ selection: { ...selection, environment: 'master' }, signal });
    assert.equal((await readSecretConfiguration()).environment, 'master');
    process.chdir(sibling);
    assert.equal(await readSecretConfiguration(), null);
    await saveSecretConfiguration({ selection: { ...selection, group: 'frontend' }, signal });
    process.chdir(project);
    assert.equal((await readSecretConfiguration()).environment, 'develop');
    if (process.platform !== 'win32') {
      const alias = join(root, 'alias');
      await symlink(project, alias, 'dir');
      process.chdir(alias);
      assert.equal((await readSecretConfiguration()).directory, project);
      assert.equal((await stat(storage)).mode & 0o777, 0o700);
      assert.equal((await stat(join(storage, 'envault'))).mode & 0o777, 0o700);
    }
    const files = await readdir(join(storage, 'envault'));
    assert.equal(files.length, 3);
    for (const name of files) {
      const file = join(storage, 'envault', name);
      const contents = JSON.parse(await readFile(file, 'utf8'));
      assert.equal('token' in contents, false);
      if (process.platform !== 'win32') {
        assert.equal((await stat(file)).mode & 0o777, 0o600);
      }
      if (contents.directory === child) {
        await writeFile(file, '{broken-private-content');
      }
    }
    process.chdir(child);
    await assert.rejects(readSecretConfiguration, (error) => {
      assert.match(error.message, /Invalid Envault configuration/);
      assert.doesNotMatch(error.message, /broken-private-content/);
      return true;
    });
  } finally {
    process.chdir(previousDirectory);
    if (previousConfig === undefined) {
      delete process.env.RDC_TEST_CONFIG_DIR;
    } else {
      process.env.RDC_TEST_CONFIG_DIR = previousConfig;
    }
    await rm(root, { recursive: true, force: true });
  }
});
