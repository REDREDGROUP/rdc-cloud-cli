import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { list } from 'tar';
import { createSourceArchive } from '../dist/app-archive.js';
import { deployApplication } from '../dist/app-deploy.js';
import { resolveDeployTargets } from '../dist/app-target.js';
import { uploadArchive } from '../dist/app-upload.js';
import { readProjectApps, writeProjectApp } from '../dist/project-file.js';
import { formatProgressBar } from '../dist/terminal-progress.js';

const project = '22222222-2222-4222-8222-222222222222';
const applicationId = '11111111-1111-4111-8111-111111111111';
const buildId = '33333333-3333-4333-8333-333333333333';
const token = `rdc_${'x'.repeat(43)}`;
const application = { id: applicationId, name: 'web', status: 'RUNNING', url: 'https://web.example.test' };
const operationId = '44444444-4444-4444-8444-444444444444';
const consoleUrl = `https://console.example.test/cloud-build/builds/${buildId}?project=my-project`;
const build = (status, errorCode = null) => ({
  id: buildId,
  status,
  errorCode,
  deploymentOperationId: status === 'SUCCEEDED' ? operationId : null,
  consoleUrl,
});

const fixture = async (run) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rdc-app-deploy-')));
  const source = join(root, 'source');
  const uploads = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      uploads.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
      res.statusCode = 200;
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const uploadUrl = `http://127.0.0.1:${server.address().port}/upload?signature=synthetic-signature`;

  await mkdir(join(source, 'node_modules', 'left-pad'), { recursive: true });
  await writeFile(join(source, 'package.json'), '{"name":"web"}\n');
  await writeFile(join(source, 'server.js'), 'console.log("hello");\n');
  await writeFile(join(source, '.env'), 'SECRET=synthetic-secret\n');
  await writeFile(join(source, '.env.example'), 'SECRET=\n');
  await writeFile(join(source, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');

  const previous = process.env.RDC_TOKEN;
  const fetch = globalThis.fetch;
  const write = process.stdout.write;
  const errorWrite = process.stderr.write;
  const requests = [];
  let output = '';
  let errors = '';
  const state = {
    application: { status: 200, body: application },
    created: { status: 201, body: application },
    builds: [build('SUCCEEDED')],
    logs: [{ text: '==> Building\nDetected a Node.js application\n', nextOffset: 40, isComplete: true }],
    operation: { id: operationId, status: 'SUCCEEDED' },
  };
  process.env.RDC_TOKEN = token;
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') {
      return write.call(process.stdout, chunk, ...rest);
    }
    output += chunk;
    return true;
  };
  process.stderr.write = (chunk) => {
    errors += String(chunk);
    return true;
  };
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    requests.push({ method: options.method, path, body, authorization: options.headers.Authorization });
    const json = (status, value) => new Response(JSON.stringify(value), { status });
    if (options.method === 'POST' && path.endsWith('/compute/applications')) {
      return json(state.created.status, state.created.body);
    }
    if (options.method === 'POST' && path.endsWith('/builds')) {
      return json(201, {
        build: build('WAITING_FOR_SOURCE'),
        upload: { url: uploadUrl, headers: { 'x-checksum': 'a' } },
      });
    }
    if (path.includes('/operations/')) {
      return json(200, state.operation);
    }
    if (path.endsWith('/start')) {
      return json(200, build('QUEUED'));
    }
    if (path.endsWith('/logs')) {
      return json(200, state.logs.length > 1 ? state.logs.shift() : state.logs[0]);
    }
    if (path.includes('/builds/')) {
      return json(200, state.builds.length > 1 ? state.builds.shift() : state.builds[0]);
    }
    return json(state.application.status, state.application.body);
  };

  const deploy = (overrides = {}) =>
    deployApplication({
      project,
      app: 'web',
      directory: source,
      all: false,
      create: null,
      apiUrl: undefined,
      json: false,
      debug: false,
      waitTimeoutSeconds: 60,
      signal: new AbortController().signal,
      ...overrides,
    });

  try {
    await run({ state, requests, uploads, uploadUrl, deploy, source, output: () => output, errors: () => errors });
  } finally {
    globalThis.fetch = fetch;
    process.stdout.write = write;
    process.stderr.write = errorWrite;
    if (previous === undefined) {
      delete process.env.RDC_TOKEN;
    } else {
      process.env.RDC_TOKEN = previous;
    }
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
};

const listArchive = async ({ body, directory }) => {
  const path = join(directory, 'uploaded.tar.gz');
  const names = [];
  await writeFile(path, body);
  await list({ file: path, onReadEntry: (entry) => names.push(entry.path) });
  await rm(path);
  return names.toSorted();
};

test('ca deploy packs, uploads, builds and prints only the address', () =>
  fixture(async ({ requests, uploads, uploadUrl, deploy, source, output, errors }) => {
    await deploy();

    const created = requests.find((request) => request.method === 'POST' && request.path.endsWith('/builds'));
    const [upload] = uploads;

    assert.equal(uploads.length, 1);
    assert.equal(upload.method, 'PUT');
    assert.equal(upload.headers['x-checksum'], 'a');
    assert.equal(upload.headers['content-length'], String(upload.body.length));
    assert.equal(upload.headers.authorization, undefined);
    assert.deepEqual(created.body, {
      sizeBytes: upload.body.length,
      sha256: createHash('sha256').update(upload.body).digest('hex'),
    });
    assert.deepEqual(await listArchive({ body: upload.body, directory: source }), [
      '.env.example',
      'package.json',
      'server.js',
    ]);
    assert.deepEqual(
      requests.map((request) => `${request.method} ${request.path.split(`/v1/projects/${project}/`)[1]}`),
      [
        'GET compute/applications/web',
        'POST compute/applications/web/builds',
        `POST compute/applications/web/builds/${buildId}/start`,
        `GET compute/applications/web/builds/${buildId}`,
        `GET compute/applications/web/builds/${buildId}/logs`,
        `GET operations/${operationId}`,
        'GET compute/applications/web',
      ],
    );
    assert.match(errors(), /✓ Build succeeded\n[\s\S]*✓ Deployed\n/);
    assert.equal(output(), 'https://web.example.test\n');
    assert.match(
      errors(),
      /Packed 3 files \(.*, without \.git and node_modules\)\n {2}Not uploaded: \.env\n {2}Environment files stay on this machine\./,
    );
    assert.match(errors(), /Uploaded/);
    assert.match(errors(), /Detected a Node\.js application/);
    assert.doesNotMatch(`${output()}${errors()}`, new RegExp(`${token}|synthetic-signature|synthetic-secret`));
    assert.ok(!errors().includes(uploadUrl));
  }));

test('ca deploy follows a running build and strips control characters from its log', () =>
  fixture(async ({ state, deploy, output, errors }) => {
    state.builds = [build('BUILDING'), build('SUCCEEDED')];
    state.logs = [
      { text: 'step one\n\u001b[31mred\u0007\n', nextOffset: 20, isComplete: false },
      { text: 'step two\n', nextOffset: 30, isComplete: true },
    ];

    await deploy({ json: true });

    assert.deepEqual(JSON.parse(output()), {
      app: 'web',
      buildId,
      status: 'SUCCEEDED',
      url: 'https://web.example.test',
      consoleUrl,
    });
    assert.match(errors(), /step one\n\[31mred\nstep two\n/);
  }));

test('ca deploy reports a failed build with its code and exits with an error', () =>
  fixture(async ({ state, deploy, output }) => {
    state.builds = [build('FAILED', 'BUILD_FAILED')];

    await assert.rejects(deploy(), (error) => {
      assert.match(error.message, /The build failed\. See the build output above\. \(BUILD_FAILED, build /);
      assert.ok(error.message.endsWith(`\n  Build: ${consoleUrl}`));
      return true;
    });
    assert.equal(output(), '');
  }));

test('ca deploy fails when the build succeeds but the deployment does not', () =>
  fixture(async ({ state, deploy, output, errors }) => {
    state.operation = { id: operationId, status: 'FAILED' };

    await assert.rejects(deploy(), (error) => {
      assert.match(error.message, /the deployment did not succeed[\s\S]*\(FAILED, operation /);
      assert.ok(error.message.endsWith(`\n  Build: ${consoleUrl}`));
      return true;
    });
    assert.equal(output(), '');
    assert.match(errors(), /✓ Build succeeded/);
    assert.doesNotMatch(errors(), /✓ Deployed/);
  }));

test('ca deploy works with a server that sends no build address and ignores an unsafe one', () =>
  fixture(async ({ state, deploy, output }) => {
    const { consoleUrl: _omitted, ...withoutAddress } = build('FAILED', 'BUILD_FAILED');

    state.builds = [withoutAddress];
    await assert.rejects(deploy(), (error) => {
      assert.doesNotMatch(error.message, /Build: /);
      return true;
    });

    state.builds = [{ ...build('FAILED', 'BUILD_FAILED'), consoleUrl: 'https://console.example.test/\u001b[31mx' }];
    await assert.rejects(deploy(), (error) => {
      assert.doesNotMatch(error.message, /Build: /);
      assert.ok(!error.message.includes('\u001b'));
      return true;
    });
    assert.equal(output(), '');
  }));

test('ca deploy creates a missing application only with --create', () =>
  fixture(async ({ state, requests, uploads, deploy }) => {
    state.application = { status: 404, body: { message: 'APPLICATION_NOT_FOUND' } };

    await assert.rejects(deploy(), /No application "web" in this project/);
    assert.equal(uploads.length, 0);
    assert.ok(!requests.some((request) => request.method === 'POST'));

    await deploy({ create: { region: 'test-region', cpuCores: 1, memoryMb: 512 }, waitTimeoutSeconds: null });

    const created = requests.find((request) => request.method === 'POST' && request.path.endsWith('/applications'));

    assert.deepEqual(created.body, { name: 'web', region: 'test-region', cpuCores: 1, memoryMb: 512 });
    assert.equal(uploads.length, 1);
  }));

test('ca deploy --no-wait returns after starting the build', () =>
  fixture(async ({ requests, deploy, output }) => {
    await deploy({ waitTimeoutSeconds: null, json: true });

    assert.deepEqual(JSON.parse(output()), { app: 'web', buildId, status: 'QUEUED', consoleUrl });
    assert.ok(!requests.some((request) => request.path.endsWith('/logs')));
  }));

test('ca deploy needs a target and a project UUID before any request', () =>
  fixture(async ({ requests, deploy }) => {
    await assert.rejects(deploy({ project: undefined, app: undefined }), /run rdc ca init/);
    await assert.rejects(deploy({ project: 'my-project' }), /not a project slug/);
    assert.equal(requests.length, 0);
  }));

test('upload refuses an address that is neither HTTPS nor on this machine', async () => {
  const upload = () =>
    uploadArchive({
      url: 'http://storage.example.test/upload',
      headers: {},
      path: '/nonexistent',
      sizeBytes: 1,
      onProgress: () => undefined,
      signal: new AbortController().signal,
    });

  assert.throws(upload, /Invalid upload address/);
});

test('rdc.yaml keeps its other sections when the app section is written and rejects a path outside', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rdc-app-file-')));
  const signal = new AbortController().signal;

  try {
    await writeFile(join(directory, 'rdc.yaml'), '# shared\nsecret:\n  workspace: 1\n');
    await writeProjectApp({ directory, app: { project, name: 'web', directory: 'apps/web' }, signal });

    const contents = await readFile(join(directory, 'rdc.yaml'), 'utf8');

    assert.match(contents, /# shared\nsecret:\n {2}workspace: 1\n/);
    assert.deepEqual(await readProjectApps(directory), {
      path: join(directory, 'rdc.yaml'),
      apps: [{ name: 'web', project, directory: 'apps/web' }],
    });

    await writeFile(
      join(directory, 'rdc.yaml'),
      `cloud_app:\n  web:\n    project: ${project}\n    directory: ../outside\n`,
    );
    await assert.rejects(readProjectApps(directory), /Invalid .*rdc\.yaml/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('in a Git repository ignored files and untracked environment files stay out of the archive', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rdc-app-git-')));
  const signal = new AbortController().signal;
  const git = (...args) => spawnSync('git', ['-C', directory, ...args], { encoding: 'utf8' });

  try {
    assert.equal(git('init', '--quiet').status, 0);
    await mkdir(join(directory, 'dist'));
    await writeFile(join(directory, '.gitignore'), 'dist\n');
    await writeFile(join(directory, 'index.js'), 'console.log(1);\n');
    await writeFile(join(directory, 'new-file.js'), 'console.log(2);\n');
    await writeFile(join(directory, 'dist', 'bundle.js'), 'built\n');
    await mkdir(join(directory, 'config'));
    await writeFile(join(directory, '.gitignore'), 'dist\n.env.local\n');
    await writeFile(join(directory, 'config', '.env.local'), 'SECRET=synthetic-secret\n');
    await writeFile(join(directory, '.env'), 'SECRET=synthetic-secret\n');
    await writeFile(join(directory, '.env.production'), 'PUBLIC_URL=https://example.test\n');
    assert.equal(git('add', 'index.js', '.gitignore', '.env.production').status, 0);

    const archive = await createSourceArchive({ directory, signal });
    const names = [];

    await list({ file: archive.path, onReadEntry: (entry) => names.push(entry.path) });
    await archive.remove();

    assert.equal(archive.usesGitIgnore, true);
    assert.deepEqual(archive.environmentFiles, ['.env', 'config/.env.local']);
    assert.deepEqual(names.toSorted(), ['.env.production', '.gitignore', 'index.js', 'new-file.js']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('ca init saves the target from options and ca deploy reads it from a subdirectory', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rdc-app-init-')));
  const main = resolve('dist/main.js');
  const run = (args, cwd) => spawnSync(process.execPath, [main, ...args], { cwd, encoding: 'utf8' });

  try {
    await mkdir(join(root, 'apps', 'web', 'src'), { recursive: true });

    const saved = run(['ca', 'init', '--project', project, '--name', 'web', '--directory', 'apps/web'], root);
    const missing = run(['ca', 'init'], root);
    const outside = run(['ca', 'init', '--project', project, '--name', 'web', '--directory', '..'], root);

    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(
      await readFile(join(root, 'rdc.yaml'), 'utf8'),
      `cloud_app:\n  web:\n    project: ${project}\n    directory: apps/web\n`,
    );
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Without a terminal, pass --project, --name/);
    assert.notEqual(outside.status, 0);
    assert.match(outside.stderr, /must be inside/);

    const target = await readProjectApps(root);

    assert.deepEqual(target, {
      path: join(root, 'rdc.yaml'),
      apps: [{ name: 'web', project, directory: 'apps/web' }],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const inDirectory = async (directory, run) => {
  const previous = process.cwd();

  process.chdir(directory);

  try {
    return await run();
  } finally {
    process.chdir(previous);
  }
};

test('rdc.yaml with several applications deploys the one --app names, or all of them with --all', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rdc-app-many-')));
  const resolveTargets = (overrides = {}) =>
    resolveDeployTargets({
      project: undefined,
      app: undefined,
      directory: undefined,
      all: false,
      choose: null,
      ...overrides,
    });

  try {
    await writeFile(
      join(root, 'rdc.yaml'),
      `cloud_app:\n  web:\n    project: ${project}\n    directory: apps/web\n  api:\n    project: ${project}\n`,
    );
    await mkdir(join(root, 'apps', 'web'), { recursive: true });

    await inDirectory(join(root, 'apps', 'web'), async () => {
      const web = { project, app: 'web', directory: join(root, 'apps', 'web') };
      const api = { project, app: 'api', directory: root };

      assert.deepEqual(await resolveTargets({ app: 'web' }), [web]);
      assert.deepEqual(await resolveTargets({ app: 'api' }), [api]);
      assert.deepEqual(await resolveTargets({ all: true }), [web, api]);
      assert.deepEqual(await resolveTargets({ choose: async (names) => names[1] }), [api]);
      assert.deepEqual(await resolveTargets({ app: 'worker' }), [
        { project, app: 'worker', directory: join(root, 'apps', 'web') },
      ]);
      await assert.rejects(resolveTargets(), /lists several applications \(web, api\)\. Pass --app <name> or --all/);
      await assert.rejects(resolveTargets({ all: true, app: 'web' }), /--all deploys every application/);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the progress bar shows the share and the sizes', () => {
  assert.equal(
    formatProgressBar({ loaded: 512 * 1024, total: 1024 * 1024 }),
    `${'█'.repeat(12)}${'░'.repeat(12)} 50%  512.0 KB / 1.0 MB`,
  );
});
