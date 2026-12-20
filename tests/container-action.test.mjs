import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { runContainerAction } from '../dist/container-action.js';

const resourceId = '11111111-1111-4111-8111-111111111111';
const project = '22222222-2222-4222-8222-222222222222';
const operationId = '33333333-3333-4333-8333-333333333333';
const token = `rdc_${'x'.repeat(43)}`;
const args = {
  action: 'redeploy',
  resourceId,
  project,
  imageTag: null,
  apiUrl: undefined,
  json: true,
  logs: false,
  debug: false,
  waitTimeoutSeconds: null,
  signal: new AbortController().signal,
};
const accepted = { accepted: true, operationId, deploymentId: 'deployment-1' };

const fixture = async (run) => {
  const previous = process.env.RDC_TOKEN;
  const fetch = globalThis.fetch;
  const write = process.stdout.write;
  const errorWrite = process.stderr.write;
  const requests = [];
  let output = '';
  let errors = '';
  process.env.RDC_TOKEN = token;
  // The test runner reports through stdout with binary chunks while a test waits; pass those through.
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
  const state = { status: 202, body: accepted, error: undefined, operations: [] };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    options.signal.throwIfAborted();
    if (state.error) {
      throw state.error;
    }
    if (url.includes('/operations/')) {
      const next = state.operations.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(next.body), { status: next.status });
    }
    return new Response(JSON.stringify(state.body), { status: state.status });
  };
  try {
    await run({ state, requests, output: () => output, errors: () => errors });
  } finally {
    globalThis.fetch = fetch;
    process.stdout.write = write;
    process.stderr.write = errorWrite;
    if (previous === undefined) {
      delete process.env.RDC_TOKEN;
    } else {
      process.env.RDC_TOKEN = previous;
    }
  }
};

const operation = (status) => ({ status: 200, body: { id: operationId, status, internal: token } });

test('ce redeploy sends a scoped POST and prints only accepted response fields', () =>
  fixture(async ({ requests, output, state }) => {
    state.body = { ...accepted, internal: 'must-not-leak' };
    await runContainerAction(args);
    assert.deepEqual(JSON.parse(output()), accepted);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.endsWith(`/v1/projects/${project}/compute/containers/${resourceId}/redeploy`));
    assert.equal(requests[0].options.method, 'POST');
    assert.equal(requests[0].options.body, undefined);
    assert.equal(requests[0].options.headers.Authorization, `Bearer ${token}`);
    assert.equal(requests[0].options.redirect, 'error');
    assert.equal(requests[0].options.cache, 'no-store');
    assert.ok(!output().includes(token));
  }));

test('ce commands send a service account token from RDC_TOKEN and wait with the same token', () =>
  fixture(async ({ requests, state }) => {
    const serviceAccountToken = `rdcs_${'s'.repeat(43)}`;
    process.env.RDC_TOKEN = serviceAccountToken;
    state.operations = [operation('SUCCEEDED')];
    await runContainerAction({ ...args, action: 'restart', waitTimeoutSeconds: 10 });
    assert.equal(requests.length, 2);
    assert.match(requests[0].url, /\/compute\/containers\/[^/]+\/restart$/);
    for (const request of requests) {
      assert.equal(request.options.headers.Authorization, `Bearer ${serviceAccountToken}`);
    }
  }));

test('ce redeploy --image-tag posts only the tag to the image deployment route', () =>
  fixture(async ({ requests }) => {
    await runContainerAction({ ...args, imageTag: 'v1.2.0' });
    assert.ok(requests[0].url.endsWith(`/containers/${resourceId}/deploy-image`));
    assert.deepEqual(JSON.parse(requests[0].options.body), { imageTag: 'v1.2.0' });
    assert.equal(requests[0].options.headers['Content-Type'], 'application/json');
  }));

for (const action of ['start', 'stop', 'restart']) {
  test(`ce ${action} posts to its route and accepts responses without a deployment`, () =>
    fixture(async ({ requests, state, output }) => {
      state.body = { accepted: true, operationId };
      await runContainerAction({ ...args, action, json: false });
      assert.ok(requests[0].url.endsWith(`/containers/${resourceId}/${action}`));
      assert.match(output(), /accepted \(not completed\)/);
      assert.doesNotMatch(output(), /Deployment:/);
    }));
}

test('ce validates identifiers, tags and token destination before any requests', () =>
  fixture(async ({ requests }) => {
    await assert.rejects(runContainerAction({ ...args, resourceId: ' ' }), /resource UUID or name/);
    await assert.rejects(runContainerAction({ ...args, project: 'slug' }), /project-uuid/);
    for (const imageTag of ['', '-x', 'a b', 'a/b', 'x'.repeat(129)]) {
      await assert.rejects(runContainerAction({ ...args, imageTag }), /--image-tag/);
    }
    await assert.rejects(runContainerAction({ ...args, apiUrl: 'https://untrusted.example.test' }), /default RDC API/);
    for (const resourceId of ['.', '..', 'x'.repeat(101)]) {
      await assert.rejects(runContainerAction({ ...args, resourceId }), /resource UUID or name/);
    }
    assert.equal(requests.length, 0);
  }));

for (const status of [200, 307, 400, 401, 403, 404, 409, 422, 502]) {
  test(`ce never retries or leaks error bodies for HTTP ${status}`, () =>
    fixture(async ({ requests, state, output }) => {
      state.status = status;
      state.body = { message: token };
      await assert.rejects(runContainerAction(args), new RegExp(`HTTP ${status}`));
      assert.equal(requests.length, 1);
      assert.equal(output(), '');
    }));
}

for (const [message, pattern] of [
  ['CONTAINER_NAME_AMBIGUOUS', /Use the resource UUID/],
  ['ARTIFACT_IMAGE_NOT_FOUND', /not found in the project registry/],
  ['CONTAINER_IMAGE_SETTING_UNSUPPORTED', /deployed from an image/],
  ['CONTAINER_OPERATION_IN_PROGRESS', /Another operation/],
]) {
  test(`ce explains ${message} without exposing the response body`, () =>
    fixture(async ({ state, requests }) => {
      state.status =
        message === 'CONTAINER_NAME_AMBIGUOUS' || message === 'CONTAINER_OPERATION_IN_PROGRESS' ? 409 : 400;
      state.body = { message, internal: token };
      await assert.rejects(runContainerAction({ ...args, imageTag: 'v1' }), pattern);
      assert.equal(requests.length, 1);
    }));
}

test('ce treats a lost response as uncertain and never retries', () =>
  fixture(async ({ state, requests }) => {
    state.error = new Error(token);
    await assert.rejects(runContainerAction(args), /may have been accepted/);
    assert.equal(requests.length, 1);
  }));

test('ce rejects malformed acceptance and preserves cancellation', () =>
  fixture(async ({ state }) => {
    state.body = { accepted: false };
    await assert.rejects(runContainerAction(args), /Invalid redeploy response/);
    state.body = { accepted: true, operationId };
    await assert.rejects(runContainerAction(args), /Invalid redeploy response/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(runContainerAction({ ...args, signal: controller.signal }), { name: 'AbortError' });
  }));

test('ce encodes resource names as one path segment', () =>
  fixture(async ({ requests }) => {
    const name = 'API café/#1?x=2';
    await runContainerAction({ ...args, resourceId: name });
    assert.ok(requests[0].url.endsWith(`/containers/${encodeURIComponent(name)}/redeploy`));
  }));

test('ce --wait polls the accepted operation until it succeeds', () =>
  fixture(async ({ state, requests, output }) => {
    state.operations = [operation('IN_PROGRESS'), operation('SUCCEEDED')];
    await runContainerAction({ ...args, waitTimeoutSeconds: 60 });
    assert.deepEqual(JSON.parse(output()), { ...accepted, status: 'SUCCEEDED' });
    assert.equal(requests.length, 3);
    assert.ok(requests[1].url.endsWith(`/v1/projects/${project}/operations/${operationId}`));
    assert.equal(requests[1].options.method, undefined);
    assert.equal(requests.filter((request) => request.options.method === 'POST').length, 1);
    assert.ok(!output().includes(token));
  }));

test('ce --wait exits with an error when the operation fails', () =>
  fixture(async ({ state, output }) => {
    state.operations = [operation('FAILED')];
    await assert.rejects(runContainerAction({ ...args, waitTimeoutSeconds: 60 }), /failed\. Check the deployment logs/);
    assert.equal(JSON.parse(output()).status, 'FAILED');
  }));

test('ce --wait stops on a denied status read without repeating the request', () =>
  fixture(async ({ state, requests }) => {
    state.operations = [{ status: 403, body: { message: token } }];
    await assert.rejects(
      runContainerAction({ ...args, waitTimeoutSeconds: 60 }),
      /HTTP 403\)\. The operation continues/,
    );
    assert.equal(requests.filter((request) => request.options.method === 'POST').length, 1);
  }));

const logPage = (lines, cursor, complete, operationStatus = 'IN_PROGRESS') => ({
  status: 200,
  body: { lines, cursor, available: true, complete, operationStatus, internal: token },
});

test('ce shows the error code of a failed request with any known explanation', () =>
  fixture(async ({ state }) => {
    state.status = 502;
    state.body = { message: 'CONTAINER_REDEPLOY_FAILED' };
    await assert.rejects(runContainerAction(args), /request failed \(HTTP 502, CONTAINER_REDEPLOY_FAILED\)/);
    state.status = 409;
    state.body = { message: 'CONTAINER_OPERATION_IN_PROGRESS' };
    await assert.rejects(runContainerAction(args), /Wait for it to finish\. \(CONTAINER_OPERATION_IN_PROGRESS\)/);
    state.status = 500;
    state.body = { message: 'Internal details with spaces' };
    await assert.rejects(runContainerAction(args), /request failed \(HTTP 500\)\./);
  }));

test('ce names the missing permission and the narrowest roles that include it', () =>
  fixture(async ({ state, requests }) => {
    state.status = 403;
    state.body = {
      message: 'IAM_PERMISSION_DENIED',
      requiredPermission: 'container_engine.instances.deploy',
      suggestedRoles: ['roles/container_engine.editor', 'roles/container_engine.admin', 'roles/editor', 'roles/owner'],
    };
    await assert.rejects(
      runContainerAction(args),
      /request failed \(HTTP 403, IAM_PERMISSION_DENIED\)\. Missing permission: container_engine\.instances\.deploy\. Roles that include it, narrowest first: roles\/container_engine\.editor, roles\/container_engine\.admin, roles\/editor\. Ask a workspace or project admin to grant one\.$/,
    );
    state.body = { message: 'IAM_PERMISSION_DENIED', requiredPermission: 'container_engine.instances.deploy' };
    await assert.rejects(
      runContainerAction(args),
      /Missing permission: container_engine\.instances\.deploy\. Ask a workspace or project admin to grant a role that includes it\.$/,
    );
    assert.equal(requests.length, 2);
  }));

test('ce prints only catalog-shaped permission and role names from an error body', () =>
  fixture(async ({ state }) => {
    state.status = 403;
    state.body = {
      message: 'IAM_PERMISSION_DENIED',
      requiredPermission: `deploy ${token}`,
      suggestedRoles: [token, 'roles/editor'],
    };
    await assert.rejects(runContainerAction(args), (error) => {
      assert.match(error.message, /Check login, project, permissions and active operations/);
      assert.doesNotMatch(error.message, new RegExp(token));
      return true;
    });
    state.body = {
      message: 'IAM_PERMISSION_DENIED',
      requiredPermission: 'container_engine.instances.deploy',
      suggestedRoles: [token, 'roles/editor', 42],
    };
    await assert.rejects(runContainerAction(args), (error) => {
      assert.match(error.message, /narrowest first: roles\/editor\. Ask/);
      assert.doesNotMatch(error.message, new RegExp(token));
      return true;
    });
  }));

test('ce --logs requires --wait and plain output before any request', () =>
  fixture(async ({ requests }) => {
    await assert.rejects(runContainerAction({ ...args, json: false, logs: true }), /--logs requires --wait/);
    await assert.rejects(
      runContainerAction({ ...args, logs: true, waitTimeoutSeconds: 60 }),
      /--logs cannot be combined/,
    );
    assert.equal(requests.length, 0);
  }));

test('ce --wait --logs prints new deployment lines in order until the operation completes', () =>
  fixture(async ({ state, requests, output }) => {
    state.operations = [
      logPage(['Pulling image', 'Starting'], '2', false),
      logPage(['Started'], '3', true, 'SUCCEEDED'),
    ];
    await runContainerAction({ ...args, json: false, logs: true, waitTimeoutSeconds: 60 });
    assert.match(output(), /Operation: [\s\S]*Pulling image\nStarting\nStarted\nOperation succeeded\.\n$/);
    const logRequests = requests.filter((request) => request.url.includes('/deployment-logs'));
    assert.ok(logRequests[0].url.endsWith(`/operations/${operationId}/deployment-logs?after=0`));
    assert.ok(logRequests[1].url.endsWith('/deployment-logs?after=2'));
    assert.equal(requests.filter((request) => request.options.method === 'POST').length, 1);
    assert.ok(!output().includes(token));
  }));

test('ce --logs exits with an error after printing the output of a failed deployment', () =>
  fixture(async ({ state, output }) => {
    state.operations = [logPage(['Build failed'], '1', true, 'FAILED')];
    await assert.rejects(
      runContainerAction({ ...args, json: false, logs: true, waitTimeoutSeconds: 60 }),
      new RegExp(`Operation ${operationId} failed`),
    );
    assert.match(output(), /Build failed\n$/);
  }));

test('ce --logs falls back to status polling without repeating the request', () =>
  fixture(async ({ state, requests, errors }) => {
    state.operations = [{ status: 404, body: {} }, operation('SUCCEEDED')];
    await runContainerAction({ ...args, json: false, logs: true, waitTimeoutSeconds: 60 });
    assert.match(errors(), /Deployment logs are not available from this server/);
    assert.ok(requests.at(-1).url.endsWith(`/operations/${operationId}`));

    state.operations = [{ status: 503, body: {} }, logPage([], '0', true, 'SUCCEEDED')];
    await runContainerAction({ ...args, json: false, logs: true, waitTimeoutSeconds: 60 });
    assert.match(errors(), /temporarily unavailable \(HTTP 503\)/);
    assert.equal(requests.filter((request) => request.options.method === 'POST').length, 2);
  }));

test('ce --debug reports request diagnostics on stderr without credentials or changing JSON output', () =>
  fixture(async ({ state, output, errors }) => {
    state.operations = [operation('SUCCEEDED')];
    await runContainerAction({ ...args, debug: true, waitTimeoutSeconds: 60 });
    assert.deepEqual(JSON.parse(output()), { ...accepted, status: 'SUCCEEDED' });
    assert.match(
      errors(),
      new RegExp(
        `rdc debug: POST /v1/projects/${project}/compute/containers/${resourceId}/redeploy -> 202 \\(\\d+ ms\\)`,
      ),
    );
    assert.match(errors(), new RegExp(`rdc debug: operation ${operationId} accepted, deployment deployment-1`));
    assert.match(errors(), new RegExp(`rdc debug: GET /v1/projects/${project}/operations/${operationId} -> 200`));
    assert.match(errors(), new RegExp(`rdc debug: operation ${operationId} status SUCCEEDED`));
    assert.ok(!errors().includes(token));
    assert.ok(!errors().includes('Bearer'));
  }));

test('ce commands are discoverable and require an explicit project', () => {
  for (const action of ['redeploy', 'start', 'stop', 'restart']) {
    const help = spawnSync(process.execPath, ['dist/main.js', 'ce', action, '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--project/);
    assert.match(help.stdout, /--wait/);
    assert.match(help.stdout, /--timeout/);
    const invalid = spawnSync(process.execPath, ['dist/main.js', 'ce', action, resourceId], { encoding: 'utf8' });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /required option/);
  }
  const redeploy = spawnSync(process.execPath, ['dist/main.js', 'ce', 'redeploy', '--help'], { encoding: 'utf8' });
  assert.match(redeploy.stdout, /--image-tag/);
  assert.match(redeploy.stdout, /--logs/);
  assert.match(redeploy.stdout, /--debug/);
  const stop = spawnSync(process.execPath, ['dist/main.js', 'ce', 'stop', '--help'], { encoding: 'utf8' });
  assert.doesNotMatch(stop.stdout, /--logs/);
  const restart = spawnSync(process.execPath, ['dist/main.js', 'ce', 'restart', '--help'], { encoding: 'utf8' });
  assert.doesNotMatch(restart.stdout, /--image-tag/);
  const timeout = spawnSync(
    process.execPath,
    ['dist/main.js', 'ce', 'restart', resourceId, '--project', project, '--wait', '--timeout', '5'],
    { encoding: 'utf8' },
  );
  assert.equal(timeout.status, 1);
  assert.match(timeout.stderr, /10 to 3600/);
});
