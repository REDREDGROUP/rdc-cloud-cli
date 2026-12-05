import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createDatabase, listDatabaseOptions, resolveSelection } from '../dist/database-provisioning.js';

const project = '22222222-2222-4222-8222-222222222222';
const serverId = '44444444-4444-4444-8444-444444444444';
const otherServerId = '44444444-4444-4444-8444-444444444445';
const planId = '55555555-5555-4555-8555-555555555555';
const versionId = '66666666-6666-4666-8666-666666666666';
const proposalId = '77777777-7777-4777-8777-777777777777';
const resourceId = '11111111-1111-4111-8111-111111111111';
const operationId = '33333333-3333-4333-8333-333333333333';
const token = `rdc_${'x'.repeat(43)}`;
const plan = {
  id: planId,
  name: 'small',
  cpuCores: 0.5,
  memoryMb: 512,
  diskGb: 10,
  hourlyPrice: '0.00500000',
  monthlyEstimate: '3.65',
  currency: 'USD',
  serverIds: [serverId],
};
const options = {
  servers: [
    { id: serverId, name: 'seoul-1' },
    { id: otherServerId, name: 'seoul-2' },
  ],
  plans: [plan],
  versions: [{ id: versionId, engine: 'POSTGRESQL', version: '18', isDefault: true }],
};
const proposal = {
  proposalId,
  name: 'app-database',
  serverId,
  serverName: 'seoul-1',
  planId,
  planName: 'small',
  cpuCores: 0.5,
  memoryMb: 512,
  diskGb: 10,
  versionId,
  engine: 'POSTGRESQL',
  version: '18',
  hourlyPrice: '0.00500000',
  monthlyEstimate: '3.65',
  currency: 'USD',
  expiresAt: '2030-01-01T00:00:00.000Z',
};
const created = { accepted: true, resourceId, operationId };
const args = {
  kind: 'rdb',
  name: 'app-database',
  project,
  selection: { plan: 'small' },
  apiUrl: undefined,
  yes: true,
  json: true,
  debug: false,
  waitTimeoutSeconds: null,
  signal: new AbortController().signal,
};

const fixture = async (run) => {
  const previous = process.env.RDC_TOKEN;
  const fetch = globalThis.fetch;
  const write = process.stdout.write;
  const errorWrite = process.stderr.write;
  const requests = [];
  let output = '';
  process.env.RDC_TOKEN = token;
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== 'string') {
      return write.call(process.stdout, chunk, ...rest);
    }
    output += chunk;
    return true;
  };
  process.stderr.write = () => true;
  const state = { createStatus: 202, createBody: created };
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/options')) {
      return new Response(JSON.stringify(options), { status: 200 });
    }
    if (url.endsWith('/proposals')) {
      return new Response(JSON.stringify(proposal), { status: 201 });
    }
    if (url.endsWith('/create')) {
      return new Response(JSON.stringify(state.createBody), { status: state.createStatus });
    }
    return new Response(JSON.stringify({ id: operationId, status: 'SUCCEEDED' }), { status: 200 });
  };
  try {
    await run({ requests, state, output: () => output });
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

test('resolves the plan by name, its only server and the default version', () => {
  assert.deepEqual(resolveSelection({ options, selection: { plan: 'small' } }), { serverId, planId, versionId });
  assert.throws(() => resolveSelection({ options, selection: { plan: 'large' } }), /Unknown or ambiguous plan/);
  assert.throws(
    () => resolveSelection({ options, selection: { plan: 'small', server: 'seoul-2' } }),
    /server for this plan "seoul-2"/,
  );
  assert.throws(
    () => resolveSelection({ options, selection: { plan: 'small', engineVersion: '17' } }),
    /--engine-version/,
  );
});

test('rdb create prepares a proposal, creates from it and prints JSON', () =>
  fixture(async ({ requests, output }) => {
    await createDatabase(args);
    assert.deepEqual(
      requests.map((request) => [request.init.method, new URL(request.url).pathname]),
      [
        ['GET', `/v1/projects/${project}/provisioning/relational-databases/options`],
        ['POST', `/v1/projects/${project}/provisioning/relational-databases/proposals`],
        ['POST', `/v1/projects/${project}/provisioning/relational-databases/proposals/${proposalId}/create`],
      ],
    );
    assert.deepEqual(JSON.parse(requests[1].init.body), { name: 'app-database', serverId, planId, versionId });
    assert.deepEqual(JSON.parse(output()), { proposal, ...created });
    assert.ok(!output().includes(token));
  }));

test('mdb create uses the memory database routes and waits for the operation', () =>
  fixture(async ({ requests, output }) => {
    await createDatabase({ ...args, kind: 'mdb', waitTimeoutSeconds: 10 });
    assert.match(requests[0].url, /\/provisioning\/memory-databases\/options$/);
    assert.match(requests.at(-1).url, new RegExp(`/operations/${operationId}$`));
    assert.equal(JSON.parse(output()).status, 'SUCCEEDED');
  }));

test('create without --yes outside a terminal fails before creating', () =>
  fixture(async ({ requests }) => {
    await assert.rejects(createDatabase({ ...args, yes: false, json: false }), /pass --yes/);
    assert.equal(requests.filter((request) => request.url.endsWith('/create')).length, 0);
  }));

test('--json without --yes is rejected before any request', () =>
  fixture(async ({ requests }) => {
    await assert.rejects(createDatabase({ ...args, yes: false }), /--json requires --yes/);
    assert.equal(requests.length, 0);
  }));

test('service account tokens are rejected before any request', () =>
  fixture(async ({ requests }) => {
    process.env.RDC_TOKEN = `rdcs_${'s'.repeat(43)}`;
    await assert.rejects(createDatabase(args), /Sign in with rdc login/);
    await assert.rejects(listDatabaseOptions({ ...args }), /Sign in with rdc login/);
    assert.equal(requests.length, 0);
  }));

test('invalid names and project slugs fail before any request', () =>
  fixture(async ({ requests }) => {
    await assert.rejects(createDatabase({ ...args, name: 'Bad_Name' }), /lowercase letters/);
    await assert.rejects(createDatabase({ ...args, project: 'my-project' }), /project-uuid/);
    assert.equal(requests.length, 0);
  }));

test('known API errors are explained', () =>
  fixture(async ({ state }) => {
    state.createStatus = 409;
    state.createBody = { message: 'PROVISIONING_PROPOSAL_PRICE_CHANGED' };
    await assert.rejects(createDatabase(args), /price changed.*PROVISIONING_PROPOSAL_PRICE_CHANGED/);
  }));

test('a denied create names the missing permission and the roles that include it', () =>
  fixture(async ({ state }) => {
    state.createStatus = 403;
    state.createBody = {
      message: 'IAM_PERMISSION_DENIED',
      requiredPermission: 'relational_database.instances.create',
      suggestedRoles: ['roles/relational_database.editor', 'roles/editor'],
    };
    await assert.rejects(
      createDatabase(args),
      /IAM_PERMISSION_DENIED\) Missing permission: relational_database\.instances\.create\. Roles that include it, narrowest first: roles\/relational_database\.editor, roles\/editor\./,
    );
  }));

test('options prints plans with monthly estimates and servers', () =>
  fixture(async ({ output }) => {
    await listDatabaseOptions({ ...args, json: false });
    assert.match(output(), /small {2}0\.5 vCPU, 512 MB memory, 10 GB disk {2}USD 3\.65\/month {2}servers: seoul-1/);
    assert.match(output(), /POSTGRESQL 18 \(default\)/);
  }));

test('database command help is available without credentials', () => {
  for (const command of [['rdb'], ['mdb', 'create', '--help'], ['rdb', 'options', '--help']]) {
    const result = spawnSync(
      process.execPath,
      ['--import', new URL('./helpers/register-keyring.mjs', import.meta.url).href, 'dist/main.js', ...command],
      {
        encoding: 'utf8',
        env: { ...process.env, RDC_TOKEN: 'invalid', RDC_TEST_CONFIG_DIR: '', RDC_TEST_VAULT_FAILURE: 'constructor' },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: rdc (rdb|mdb)/);
  }
});
