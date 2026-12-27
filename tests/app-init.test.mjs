import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initApplication } from '../dist/app-init.js';
import { chooseApplication, chooseProject } from '../dist/app-init-target.js';

const token = `rdc_${'x'.repeat(43)}`;
const workspaceA = { id: '11111111-1111-4111-8111-111111111111', name: 'Acme' };
const workspaceB = { id: '22222222-2222-4222-8222-222222222222', name: 'Side projects' };
const shop = { id: '33333333-3333-4333-8333-333333333333', name: 'Shop', slug: 'shop-project' };
const blog = { id: '44444444-4444-4444-8444-444444444444', name: 'Blog', slug: 'blog-project' };
const application = (name) => ({
  id: '55555555-5555-4555-8555-555555555555',
  name,
  status: 'RUNNING',
  url: null,
});

const withApi = async ({ workspaces, projects, applications, listStatus = 200 }, run) => {
  const fetch = globalThis.fetch;
  const requests = [];

  globalThis.fetch = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    const json = (status, value) => new Response(JSON.stringify(value), { status });

    requests.push({ method: options.method, path: pathname, authorization: options.headers.Authorization });

    if (pathname === '/v1/workspaces') {
      return json(listStatus, { items: workspaces, nextOffset: null });
    }

    if (pathname.endsWith('/projects')) {
      return json(200, { items: projects, nextOffset: null });
    }

    const offset = Number(searchParams.get('offset'));
    const limit = Number(searchParams.get('limit'));

    return json(200, { items: applications.slice(offset, offset + limit), total: applications.length });
  };

  const client = {
    endpoint: 'https://api.example.test',
    token: 'synthetic-token',
    debug: false,
    signal: new AbortController().signal,
  };

  try {
    await run({ client, requests });
  } finally {
    globalThis.fetch = fetch;
  }
};

// Answers by choice label, and records what was asked.
const scripted = (answers) => {
  const asked = [];

  return {
    asked,
    select: async ({ message, choices, initial }) => {
      asked.push({ message, choices: choices.map((choice) => choice.name), initial });
      const chosen = choices.find((choice) => choice.name === answers[message]);

      assert.ok(chosen, `no scripted answer for ${message}`);

      return chosen.value;
    },
    input: async ({ message, initial }) => {
      asked.push({ message, initial });

      return answers[message];
    },
  };
};

test('the project is chosen from the workspaces and projects of the account', async () => {
  await withApi({ workspaces: [workspaceA, workspaceB], projects: [shop, blog], applications: [] }, async (api) => {
    const prompt = scripted({ Workspace: 'Acme', Project: 'Blog (blog-project)' });

    const project = await chooseProject({ client: api.client, saved: shop.id, prompt });

    assert.equal(project, blog.id);
    assert.deepEqual(
      prompt.asked.map((question) => question.message),
      ['Workspace', 'Project'],
    );
    assert.deepEqual(prompt.asked[1].choices, ['Shop (shop-project)', 'Blog (blog-project)']);
    assert.deepEqual(prompt.asked[1].initial, shop);
    assert.equal(api.requests[1].path, `/v1/workspaces/${workspaceA.id}/projects`);
    assert.equal(api.requests[0].authorization, 'Bearer synthetic-token');
  });
});

test('a single workspace is not asked about, and no workspace or project is explained', async () => {
  await withApi({ workspaces: [workspaceA], projects: [shop], applications: [] }, async (api) => {
    const prompt = scripted({ Project: 'Shop (shop-project)' });

    assert.equal(await chooseProject({ client: api.client, saved: undefined, prompt }), shop.id);
    assert.deepEqual(
      prompt.asked.map((question) => question.message),
      ['Project'],
    );
  });
  await withApi({ workspaces: [], projects: [], applications: [] }, async (api) => {
    await assert.rejects(
      chooseProject({ client: api.client, saved: undefined, prompt: scripted({}) }),
      /belongs to no workspace/,
    );
  });
  await withApi({ workspaces: [workspaceA], projects: [], applications: [] }, async (api) => {
    await assert.rejects(
      chooseProject({ client: api.client, saved: undefined, prompt: scripted({}) }),
      /Workspace Acme has no project you can read/,
    );
  });
});

test('a service without the lists falls back to a typed project UUID', async () => {
  await withApi({ workspaces: [], projects: [], applications: [], listStatus: 404 }, async (api) => {
    const prompt = scripted({ 'Project UUID': ` ${shop.id} ` });

    assert.equal(await chooseProject({ client: api.client, saved: undefined, prompt }), shop.id);
    assert.equal(api.requests.length, 1);
  });
});

test('the application is chosen from the project, or named when it is new', async () => {
  const applications = [application('web'), application('worker')];

  await withApi({ workspaces: [], projects: [], applications }, async (api) => {
    const existing = scripted({ Application: 'worker' });

    assert.deepEqual(
      await chooseApplication({ client: api.client, project: shop.id, saved: 'web', prompt: existing }),
      {
        name: 'worker',
        exists: true,
      },
    );
    assert.equal(existing.asked[0].initial, 'web');
    assert.equal(existing.asked[0].choices.length, 3);

    const fresh = scripted({
      Application: 'A new application (created on the first deploy with --create)',
      'Application name': 'api',
    });

    assert.deepEqual(
      await chooseApplication({ client: api.client, project: shop.id, saved: undefined, prompt: fresh }),
      {
        name: 'api',
        exists: false,
      },
    );
  });
  await withApi({ workspaces: [], projects: [], applications: [] }, async (api) => {
    const prompt = scripted({ 'Application name': 'first-app' });

    assert.deepEqual(await chooseApplication({ client: api.client, project: shop.id, saved: undefined, prompt }), {
      name: 'first-app',
      exists: false,
    });
    assert.deepEqual(
      prompt.asked.map((question) => question.message),
      ['Application name'],
    );
  });
});

test('every page of a long application list is offered', async () => {
  const applications = Array.from({ length: 130 }, (_, index) => application(`app-${index}`));

  await withApi({ workspaces: [], projects: [], applications }, async (api) => {
    const prompt = scripted({ Application: 'app-129' });

    const chosen = await chooseApplication({ client: api.client, project: shop.id, saved: undefined, prompt });

    assert.equal(chosen.name, 'app-129');
    assert.equal(prompt.asked[0].choices.length, 131);
  });
});

test('ca init saves the chosen project and application and says how to create a new one', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rdc-app-init-choice-')));
  const cwd = process.cwd();
  const previous = process.env.RDC_TOKEN;
  const errorWrite = process.stderr.write;
  let errors = '';

  process.chdir(root);
  process.env.RDC_TOKEN = token;
  process.stderr.write = (chunk) => {
    errors += String(chunk);
    return true;
  };

  try {
    await withApi({ workspaces: [workspaceA], projects: [shop], applications: [application('web')] }, async () => {
      await initApplication({
        project: undefined,
        name: undefined,
        directory: undefined,
        apiUrl: undefined,
        debug: false,
        prompt: scripted({
          Project: 'Shop (shop-project)',
          Application: 'A new application (created on the first deploy with --create)',
          'Application name': 'api',
        }),
        signal: new AbortController().signal,
      });
    });

    assert.equal(await readFile(join(root, 'rdc.yaml'), 'utf8'), `cloud_app:\n  api:\n    project: ${shop.id}\n`);
    assert.match(errors, /api does not exist yet\. Create it with: rdc ca deploy --app api --create/);
    assert.equal(errors.includes(token), false);
  } finally {
    process.stderr.write = errorWrite;
    process.chdir(cwd);
    if (previous === undefined) {
      delete process.env.RDC_TOKEN;
    } else {
      process.env.RDC_TOKEN = previous;
    }
    await rm(root, { recursive: true, force: true });
  }
});
