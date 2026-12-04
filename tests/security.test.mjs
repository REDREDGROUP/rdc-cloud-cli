import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const runCli = (args, env) =>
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
    child.on('close', (code) => resolve({ code, output }));
  });

test('public package versions are npm-compatible and CLI version matches the manifest', async () => {
  const manifest = JSON.parse(await readFile('package.json', 'utf8'));
  for (const group of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, version] of Object.entries(manifest[group] ?? {})) {
      assert.doesNotMatch(version, /^(catalog|workspace|link|file):/, name);
    }
  }
  const version = execFileSync(process.execPath, ['dist/main.js', '--version'], { encoding: 'utf8' }).trim();
  assert.equal(version, manifest.version);
});

test('package allowlist excludes synthetic credentials, secrets and source files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rdc-pack-security-'));
  try {
    await writeFile(join(directory, 'package.json'), await readFile('package.json'));
    for (const path of ['dist', '.rdc', 'src', 'tests', 'completions']) {
      await mkdir(join(directory, path));
    }
    for (const path of [
      'dist/main.js',
      'dist/config.js',
      'completions/rdc.bash',
      'completions/rdc.fish',
      'completions/rdc.zsh',
      'README.md',
      '.rdc/credentials.json',
      '.env',
      'secrets.json',
      'dist/secrets.json',
      'src/fixture.ts',
      'tests/fixture.mjs',
    ]) {
      await writeFile(join(directory, path), 'SYNTHETIC_FIXTURE_ONLY');
    }
    const result = JSON.parse(
      execFileSync('npm', ['pack', directory, '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' }),
    );
    assert.deepEqual(
      result[0].files.map(({ path }) => path).sort(),
      [
        'README.md',
        'completions/rdc.bash',
        'completions/rdc.fish',
        'completions/rdc.zsh',
        'dist/config.js',
        'dist/main.js',
        'package.json',
      ].sort(),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const revokeStatus of [200, 503]) {
  test(
    `concurrent logins preserve the winner and handle revocation HTTP ${revokeStatus}`,
    { timeout: 15000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'rdc-login-race-'));
      const tokens = [`rdc_${'a'.repeat(43)}`, `rdc_${'b'.repeat(43)}`];
      const pending = [];
      const revoked = [];
      const server = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/v1/auth/device/authorize') {
          res.end(
            JSON.stringify({
              device_code: 'fixture',
              user_code: 'BCDF-GHJK',
              verification_uri: 'https://example.test/auth/cli',
              verification_uri_complete: 'https://example.test/auth/cli?user_code=BCDF-GHJK',
              expires_in: 30,
              interval: 1,
            }),
          );
          return;
        }
        if (req.url === '/v1/auth/token') {
          pending.push(res);
          if (pending.length === 2) {
            pending.forEach((response, index) => {
              response.end(JSON.stringify({ access_token: tokens[index], token_type: 'Bearer', expires_in: 3600 }));
            });
          }
          return;
        }
        if (req.url === '/v1/auth/logout') {
          revoked.push(req.headers.authorization);
          res.statusCode = revokeStatus;
          res.end('{}');
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const env = { RDC_TEST_CONFIG_DIR: directory, RDC_TEST_API_URL: `http://127.0.0.1:${address.port}` };
        const results = await Promise.all([
          runCli(['login', '--no-browser'], env),
          runCli(['login', '--no-browser'], env),
        ]);
        assert.deepEqual(results.map(({ code }) => code).sort(), [0, 1]);
        const saved = JSON.parse(await readFile(join(directory, 'credentials.json'), 'utf8'));
        assert.equal(saved.token, undefined);
        const vaultFiles = await readdir(join(directory, 'test-vault'));
        assert.equal(vaultFiles.length, 1);
        const stored = JSON.parse(await readFile(join(directory, 'test-vault', vaultFiles[0]), 'utf8'));
        assert.ok(tokens.includes(stored.token));
        assert.deepEqual(revoked, [`Bearer ${tokens.find((token) => token !== stored.token)}`]);
        const failed = results.find(({ code }) => code === 1);
        assert.match(
          failed.output,
          revokeStatus === 200 ? /Another login was saved first/ : /Review the device token in Console/,
        );
        for (const result of results) {
          for (const token of tokens) {
            assert.ok(!result.output.includes(token));
          }
        }
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}

for (const leaderExits of [true, false]) {
  test(
    `runtime cancellation kills resistant descendants; leader exits=${leaderExits}`,
    { skip: process.platform === 'win32', timeout: 15000 },
    async () => {
      const descendant = `process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); console.log('DESCENDANT:' + process.pid); setInterval(() => {}, 1000);`;
      const leader = `import { spawn } from 'node:child_process'; process.on('SIGTERM', () => { ${leaderExits ? 'process.exit(0);' : ''} }); console.log('LEADER:' + process.pid); spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {stdio:'inherit'}); setInterval(() => {},1000);`;
      const wrapper = `import { runRuntimeCommand } from './dist/runtime-process.js'; const c = new AbortController(); process.on('SIGTERM', () => c.abort('SIGTERM')); process.exitCode = await runRuntimeCommand({command:[process.execPath,'--input-type=module','-e',${JSON.stringify(leader)}],secrets:{},signal:c.signal});`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', wrapper]);
      const pids = new Set();
      let output = '';
      let cancelled = false;
      const completed = new Promise((resolve, reject) => {
        child.on('error', reject);
        child.stdout.on('data', (data) => {
          output += data;
          for (const match of output.matchAll(/(?:LEADER|DESCENDANT):(\d+)/g)) {
            pids.add(Number(match[1]));
          }
          if (pids.size === 2 && !cancelled) {
            cancelled = true;
            child.kill('SIGTERM');
          }
        });
        child.stderr.on('data', (data) => {
          output += data;
        });
        child.on('close', resolve);
      });
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
      }, 12000);
      try {
        const code = await completed;
        assert.equal(cancelled, true, output);
        assert.equal(code, leaderExits ? 0 : 137, output);
        for (const pid of pids) {
          assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        }
      } finally {
        clearTimeout(timeout);
        child.kill('SIGKILL');
        for (const pid of pids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            /* Already reaped. */
          }
        }
      }
    },
  );
}
