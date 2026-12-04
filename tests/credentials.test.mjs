import './helpers/register-keyring.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const { clearCredentials, readCredentials, saveCredentials } = await import('../dist/config.js');
const { requestCredentials } = await import('../dist/request-credentials.js');
const { runRuntimeCommand } = await import('../dist/runtime-process.js');

const original = {
  apiUrl: 'https://developer-api.example.test',
  token: `rdc_${'a'.repeat(43)}`,
  expiresAt: '2099-01-01T00:00:00.000Z',
};
const fixture = async (run) => {
  const root = await mkdtemp(join(tmpdir(), 'rdc-vault-test-'));
  const names = ['RDC_TEST_CONFIG_DIR', 'RDC_TOKEN', 'RDC_API_URL', 'RDC_TEST_VAULT_FAILURE'];
  const previous = names.map((name) => process.env[name]);
  names.forEach((name) => {
    delete process.env[name];
  });
  process.env.RDC_TEST_CONFIG_DIR = root;
  try {
    await run({ root, file: join(root, 'credentials.json') });
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous[index];
      }
    });
    await rm(root, { recursive: true, force: true });
  }
};
const safelyRejected = (error) => {
  assert.match(error.message, /credential storage/);
  assert.doesNotMatch(error.message, /SYNTHETIC_PRIVATE|SYNTHETIC_MISMATCH|rdc_aaaa/);
  return true;
};

test('login stores its token in the vault and logout clears it', () =>
  fixture(async ({ root, file }) => {
    await saveCredentials(original);
    assert.deepEqual(await readCredentials(), original);
    const metadata = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(metadata.storage, 'os-keyring');
    assert.equal(metadata.version, 1);
    assert.equal('token' in metadata, false);
    assert.deepEqual(await readCredentials(), original);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), metadata);
    await clearCredentials(original);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    assert.deepEqual(await readdir(join(root, 'test-vault')), []);
  }));

test('saved initial expiry does not prevent server-authoritative authentication', () =>
  fixture(async () => {
    const credentials = { ...original, expiresAt: '2000-01-01T00:00:00.000Z' };
    await saveCredentials(credentials);
    const request = await requestCredentials(undefined);
    assert.equal(request.token, credentials.token);
    assert.equal(request.endpoint, credentials.apiUrl);
    assert.deepEqual(request.saved, credentials);
  }));

for (const failure of ['constructor', 'write', 'read', 'mismatch']) {
  test(`login storage failure at ${failure} leaves no metadata and fails closed`, () =>
    fixture(async ({ file }) => {
      process.env.RDC_TEST_VAULT_FAILURE = failure;
      await assert.rejects(saveCredentials(original), safelyRejected);
      await assert.rejects(readFile(file), { code: 'ENOENT' });
      delete process.env.RDC_TEST_VAULT_FAILURE;
      await saveCredentials(original);
      assert.deepEqual(await readCredentials(), original);
    }));
}

test('failed metadata commit cleans its own entry and preserves a concurrently created file', () =>
  fixture(async ({ root, file }) => {
    process.env.RDC_TEST_VAULT_FAILURE = 'commit';
    await assert.rejects(saveCredentials(original), { code: 'EEXIST' });
    assert.equal(await readFile(file, 'utf8'), 'OTHER_SYNTHETIC_LOGIN');
    assert.deepEqual(await readdir(join(root, 'test-vault')), []);
  }));

test('vault deletion failure retains metadata for logout retry and new login is preserved', () =>
  fixture(async ({ file }) => {
    await saveCredentials(original);
    const before = await readFile(file, 'utf8');
    process.env.RDC_TEST_VAULT_FAILURE = 'delete';
    await assert.rejects(clearCredentials(original), safelyRejected);
    assert.equal(await readFile(file, 'utf8'), before);
    delete process.env.RDC_TEST_VAULT_FAILURE;
    await clearCredentials(original);
    const newer = { ...original, token: `rdc_${'b'.repeat(43)}` };
    await saveCredentials(newer);
    await assert.rejects(clearCredentials(original), /newer login was kept/);
    assert.deepEqual(await readCredentials(), newer);
  }));

test('metadata cannot redirect a saved token to another endpoint or config directory', () =>
  fixture(async ({ root, file }) => {
    await saveCredentials(original);
    const text = await readFile(file, 'utf8');
    const metadata = JSON.parse(text);
    await writeFile(file, JSON.stringify({ ...metadata, apiUrl: 'https://attacker.example.test' }));
    await assert.rejects(readCredentials(), safelyRejected);
    await writeFile(file, text);
    const other = join(root, 'other');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(other);
    await writeFile(join(other, 'credentials.json'), text);
    process.env.RDC_TEST_CONFIG_DIR = other;
    await assert.rejects(readCredentials(), safelyRejected);
    process.env.RDC_TEST_CONFIG_DIR = root;
    assert.deepEqual(await readCredentials(), original);
  }));

test('corrupt metadata and missing vault entries never fall back to plaintext', () =>
  fixture(async ({ root, file }) => {
    await saveCredentials(original);
    const before = await readFile(file, 'utf8');
    await writeFile(file, JSON.stringify({ ...JSON.parse(before), token: original.token }));
    await assert.rejects(readCredentials(), safelyRejected);
    await writeFile(file, before);
    await rm(join(root, 'test-vault'), { recursive: true });
    await assert.rejects(readCredentials(), safelyRejected);
    assert.equal(await readFile(file, 'utf8'), before);
  }));

test('environment authentication overrides saved and corrupt credentials without opening the vault', () =>
  fixture(async ({ file }) => {
    process.env.RDC_TOKEN = original.token;
    process.env.RDC_API_URL = original.apiUrl;
    const saved = { ...original, token: `rdc_${'b'.repeat(43)}` };
    const expected = {
      endpoint: 'https://developer-api.redredgroup.com',
      token: original.token,
      saved: undefined,
      isServiceAccount: false,
    };
    assert.deepEqual(await requestCredentials(undefined), expected);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    await saveCredentials(saved);
    process.env.RDC_TEST_VAULT_FAILURE = 'constructor';
    assert.deepEqual(await requestCredentials(undefined), expected);
    assert.deepEqual(await requestCredentials(`${expected.endpoint}/`), expected);
    await assert.rejects(requestCredentials('https://attacker.example.test'), /default RDC API/);
    await writeFile(file, 'CORRUPT_SYNTHETIC_FILE');
    assert.deepEqual(await requestCredentials(undefined), expected);
    assert.equal(await readFile(file, 'utf8'), 'CORRUPT_SYNTHETIC_FILE');
    delete process.env.RDC_TOKEN;
    await assert.rejects(requestCredentials(undefined), /metadata/);
  }));

test('empty or malformed environment tokens cannot fall back to a saved login', () =>
  fixture(async () => {
    await saveCredentials(original);
    for (const token of ['', ' ', 'invalid-sensitive-fixture', `${original.token}\n`, 'rdc_short']) {
      process.env.RDC_TOKEN = token;
      await assert.rejects(requestCredentials(undefined), (error) => {
        assert.match(error.message, /Invalid RDC_TOKEN/);
        assert.doesNotMatch(error.message, /invalid-sensitive-fixture|rdc_aaaa/);
        return true;
      });
    }
    delete process.env.RDC_TOKEN;
    assert.equal((await requestCredentials(undefined)).token, original.token);
  }));

test('runtime children exclude the reserved auth variable and preserve application secret overlays', () =>
  fixture(async () => {
    process.env.RDC_TOKEN = original.token;
    const signal = new AbortController().signal;
    for (const secrets of [{}, { RDC_TOKEN: 'app-secret', APP_VALUE: 'value' }]) {
      const result = await runRuntimeCommand({
        command: [
          process.execPath,
          '-e',
          `process.exit(!('RDC_TOKEN' in process.env) && process.env.APP_VALUE === ${JSON.stringify(secrets.APP_VALUE)} && Boolean(process.env.PATH || process.env.Path) ? 0 : 1)`,
        ],
        secrets,
        signal,
      });
      assert.equal(result, 0);
    }
    assert.equal(process.env.RDC_TOKEN, original.token);
  }));

test('legacy plaintext files report metadata recovery without modification', () =>
  fixture(async ({ file }) => {
    const contents = JSON.stringify(original);
    await writeFile(file, contents);
    await assert.rejects(readCredentials(), (error) => {
      assert.match(error.message, /unsupported.*metadata/);
      assert.doesNotMatch(error.message, /Unlock|rdc_a{43}/);
      return true;
    });
    assert.equal(await readFile(file, 'utf8'), contents);
  }));
