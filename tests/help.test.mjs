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
  assert.match(
    run([]).stdout,
    /Usage: rdc <group> <command>[\s\S]*Setup:[\s\S]*init[\s\S]*Account:[\s\S]*login[\s\S]*Compute:[\s\S]*ce[\s\S]*app[\s\S]*Data:[\s\S]*rdb[\s\S]*mdb[\s\S]*Secrets:[\s\S]*secret[\s\S]*CLI:[\s\S]*help \[command\]/,
  );
  assert.match(
    run(['secret']).stdout,
    /Setup:[\s\S]*configure[\s\S]*status[\s\S]*Read:[\s\S]*list[\s\S]*history[\s\S]*Change:[\s\S]*set[\s\S]*Use:[\s\S]*download[\s\S]*run /,
  );
  assert.match(run(['help', 'ce']).stdout, /Usage: rdc ce/);
  assert.match(run(['app']).stdout, /Usage: rdc app[\s\S]*init[\s\S]*deploy/);
  assert.match(run(['app', 'deploy', '--help']).stdout, /--no-wait[\s\S]*--timeout <seconds>[\s\S]*rdc app init/);
  assert.match(run(['secret', 'download', '--help']).stdout, /--format <format>/);
  assert.doesNotMatch(run(['secret', 'configure', '--help']).stdout, /--output/);
});

test('secret run replaces runtime, which keeps working without a help entry', () => {
  assert.doesNotMatch(run(['secret']).stdout, /runtime/);
  for (const name of ['run', 'runtime']) {
    const help = run(['secret', name, '--help']);

    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, new RegExp(`Usage: rdc secret ${name} \\[options\\] -- <command>`));
    assert.match(help.stdout, /--scope <scope>/);
  }
  const misplaced = run(['secret', 'list', '--', 'env']);

  assert.equal(misplaced.status, 1);
  assert.match(misplaced.stderr, /-- is supported only for rdc secret run\./);
});

test('invalid commands and unrelated flags fail before credential access', () => {
  for (const args of [
    ['unknown'],
    ['whoami', 'unexpected'],
    ['secret', 'configure', '--output', 'x'],
    ['secret', 'runtime', '--format', 'json'],
    ['login', '--', 'extra'],
    ['secret', 'download', '--format', 'invalid'],
    ['secret', 'download', '--scope', 'invalid'],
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
