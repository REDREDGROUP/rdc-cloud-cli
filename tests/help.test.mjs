import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const run = (args) =>
  spawnSync(
    process.execPath,
    ['--import', new URL('./helpers/register-keyring.mjs', import.meta.url).href, 'dist/main.js', ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, RDC_TOKEN: 'invalid', RDC_TEST_CONFIG_DIR: '', RDC_TEST_VAULT_FAILURE: 'constructor' },
    },
  );

test('root and nested help succeed without accessing credential storage', () => {
  for (const args of [[], ['--help'], ['secret'], ['secrets', '--help'], ['envault', 'download', '--help']]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: rdc/);
    assert.match(result.stdout, /Options:/);
    assert.doesNotMatch(result.stdout, /RDC_(API_URL|CONFIG_DIR)/);
  }
  assert.match(run([]).stdout, /Environment:[\s\S]*RDC_TOKEN/);
  assert.equal(run(['--version']).status, 0);
  assert.match(run([]).stdout, /Commands:[\s\S]*login[\s\S]*secret/);
  assert.match(run(['secret', 'download', '--help']).stdout, /--format <format>/);
  assert.doesNotMatch(run(['secret', 'configure', '--help']).stdout, /--output/);
});

test('invalid commands and unrelated flags fail before credential access', () => {
  for (const args of [
    ['unknown'],
    ['whoami', 'unexpected'],
    ['secret', 'configure', '--output', 'x'],
    ['secret', 'runtime', '--format', 'json'],
    ['login', '--', 'extra'],
    ['secret', 'download', '--format', 'invalid'],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /credential storage|Tests must isolate/);
  }
});

test('completion prints each packaged shell script without authentication', () => {
  for (const shell of ['bash', 'zsh', 'fish']) {
    const result = run(['completion', shell]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /rdc/);
  }
});
