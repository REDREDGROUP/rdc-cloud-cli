import { z } from 'zod';
import { readErrorDetail, sendAuthorizedRequest, withPermissionGuidance } from './api-request.js';

const REQUEST_TIMEOUT_MS = 60000;

export type AppClient = { endpoint: string; token: string; debug: boolean; signal: AbortSignal };
export type AppTarget = { project: string; app: string };

const applicationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  status: z.string(),
  url: z.string().nullable(),
});

// Server text reaches the terminal, so the address must be a plain HTTPS URL.
const CONSOLE_URL_PATTERN = /^https:\/\/[\x21-\x7e]{1,2000}$/;

const buildSchema = z.object({
  id: z.uuid(),
  status: z.string().min(1),
  errorCode: z.string().nullable(),
  deploymentOperationId: z.uuid().nullable().optional(),
  // Absent on servers that predate it.
  consoleUrl: z.string().regex(CONSOLE_URL_PATTERN).optional().catch(undefined),
});
export type ApplicationBuild = z.infer<typeof buildSchema>;

const createdBuildSchema = z.object({
  build: buildSchema,
  upload: z.object({ url: z.url(), headers: z.record(z.string(), z.string()) }),
});

const buildLogsSchema = z.object({ text: z.string(), nextOffset: z.number().int().min(0), isComplete: z.boolean() });

const knownErrors: Record<string, string> = {
  APPLICATION_NAME_AMBIGUOUS: 'Multiple applications have this name in the project. Use the application UUID.',
  BUILD_ALREADY_ACTIVE: 'Another build of this application is in progress. Wait for it to finish, then deploy again.',
  BUILD_SOURCE_TOO_LARGE: 'The packed source is larger than the service accepts.',
  BUILD_SOURCE_INVALID: 'The uploaded source did not match what was announced. Run the deploy again.',
  BUILD_UNAVAILABLE: 'Builds are temporarily unavailable. Try again shortly.',
  BUILD_ALREADY_STARTED: 'This build was already started.',
};

const applicationPath = ({ project, app }: AppTarget) =>
  `/v1/projects/${project}/compute/applications/${encodeURIComponent(app)}`;

const send = async ({
  client,
  method,
  path,
  body,
  label,
}: {
  client: AppClient;
  method: 'GET' | 'POST';
  path: string;
  body: unknown;
  label: string;
}) => {
  const response = await sendAuthorizedRequest({
    endpoint: client.endpoint,
    token: client.token,
    path,
    method,
    body,
    headers: {},
    timeoutMs: REQUEST_TIMEOUT_MS,
    debug: client.debug,
    signal: client.signal,
  }).catch(() => {
    client.signal.throwIfAborted();

    throw new Error(`${label} got no response. Check the network connection and try again.`);
  });

  return response;
};

const failure = async ({ response, label }: { response: Response; label: string }) => {
  const detail = await readErrorDetail(response);
  const knownError = detail.code === null ? undefined : knownErrors[detail.code];

  if (knownError) {
    return new Error(`${knownError} (${detail.code})`);
  }

  const code = detail.code === null ? `HTTP ${response.status}` : `HTTP ${response.status}, ${detail.code}`;
  const message = `${label} failed (${code}).`;

  return new Error(
    withPermissionGuidance({
      message,
      requiredPermission: detail.requiredPermission,
      suggestedRoles: detail.suggestedRoles,
    }),
  );
};

const parse = async <T>({ response, schema, label }: { response: Response; schema: z.ZodType<T>; label: string }) => {
  const parsed = schema.safeParse(await response.json().catch(() => null));

  if (!parsed.success) {
    throw new Error(`${label} returned an unexpected response. Update the CLI or try again.`);
  }

  return parsed.data;
};

const LIST_PAGE_SIZE = 100;
const MAX_LIST_PAGES = 10;

const workspacePageSchema = z.object({
  items: z.array(z.object({ id: z.uuid(), name: z.string() })),
  nextOffset: z.number().int().nullable(),
});
const projectPageSchema = z.object({
  items: z.array(z.object({ id: z.uuid(), name: z.string(), slug: z.string() })),
  nextOffset: z.number().int().nullable(),
});
const applicationPageSchema = z.object({ items: z.array(applicationSchema), total: z.number().int() });

export type ScopeOption = { id: string; name: string };
export type ProjectOption = ScopeOption & { slug: string };

const listScopePages = async <T extends ScopeOption>({
  client,
  path,
  schema,
  label,
}: {
  client: AppClient;
  path: string;
  schema: z.ZodType<{ items: T[]; nextOffset: number | null }>;
  label: string;
}) => {
  const items: T[] = [];
  let offset = 0;

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: String(LIST_PAGE_SIZE), offset: String(offset) });
    const response = await send({ client, method: 'GET', path: `${path}?${query}`, body: undefined, label });

    // A service that predates these lists answers 404; the caller falls back to typed input.
    if (response.status === 404 && page === 0) {
      return null;
    }

    if (response.status !== 200) {
      throw await failure({ response, label });
    }

    const parsed = await parse({ response, schema, label });

    items.push(...parsed.items);

    if (parsed.nextOffset === null) {
      return items;
    }

    offset = parsed.nextOffset;
  }

  return items;
};

/** Null when the service does not offer the list yet. */
export const listWorkspaces = ({ client }: { client: AppClient }) =>
  listScopePages({ client, path: '/v1/workspaces', schema: workspacePageSchema, label: 'Listing workspaces' });

/** Null when the service does not offer the list yet. */
export const listProjects = ({ client, workspace }: { client: AppClient; workspace: string }) =>
  listScopePages<ProjectOption>({
    client,
    path: `/v1/workspaces/${workspace}/projects`,
    schema: projectPageSchema,
    label: 'Listing projects',
  });

export const listApplications = async ({ client, project }: { client: AppClient; project: string }) => {
  const label = 'Listing applications';
  const names: string[] = [];

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: String(LIST_PAGE_SIZE), offset: String(page * LIST_PAGE_SIZE) });
    const path = `/v1/projects/${project}/compute/applications?${query}`;
    const response = await send({ client, method: 'GET', path, body: undefined, label });

    if (response.status !== 200) {
      throw await failure({ response, label });
    }

    const parsed = await parse({ response, schema: applicationPageSchema, label });

    names.push(...parsed.items.map((item) => item.name));

    if (names.length >= parsed.total || parsed.items.length === 0) {
      return names;
    }
  }

  return names;
};

/** Null when the project has no application with this name or UUID. */
export const findApplication = async ({ client, target }: { client: AppClient; target: AppTarget }) => {
  const label = 'Reading the application';
  const response = await send({ client, method: 'GET', path: applicationPath(target), body: undefined, label });

  if (response.status === 404) {
    return null;
  }

  if (response.status !== 200) {
    throw await failure({ response, label });
  }

  return parse({ response, schema: applicationSchema, label });
};

export const createApplication = async ({
  client,
  project,
  application,
}: {
  client: AppClient;
  project: string;
  application: { name: string; region: string; cpuCores: number; memoryMb: number };
}) => {
  const label = 'Creating the application';
  const path = `/v1/projects/${project}/compute/applications`;
  const response = await send({ client, method: 'POST', path, body: application, label });

  if (response.status !== 201) {
    throw await failure({ response, label });
  }

  return parse({ response, schema: applicationSchema, label });
};

export const createBuild = async ({
  client,
  target,
  sizeBytes,
  sha256,
}: {
  client: AppClient;
  target: AppTarget;
  sizeBytes: number;
  sha256: string;
}) => {
  const label = 'Creating the build';
  const path = `${applicationPath(target)}/builds`;
  const response = await send({ client, method: 'POST', path, body: { sizeBytes, sha256 }, label });

  if (response.status !== 201) {
    throw await failure({ response, label });
  }

  return parse({ response, schema: createdBuildSchema, label });
};

export const startBuild = async ({
  client,
  target,
  buildId,
}: {
  client: AppClient;
  target: AppTarget;
  buildId: string;
}) => {
  const label = 'Starting the build';
  const path = `${applicationPath(target)}/builds/${buildId}/start`;
  const response = await send({ client, method: 'POST', path, body: undefined, label });

  if (response.status !== 200) {
    throw await failure({ response, label });
  }

  return parse({ response, schema: buildSchema, label });
};

export const readBuild = async ({
  client,
  target,
  buildId,
}: {
  client: AppClient;
  target: AppTarget;
  buildId: string;
}) => {
  const label = 'Reading the build';
  const path = `${applicationPath(target)}/builds/${buildId}`;
  const response = await send({ client, method: 'GET', path, body: undefined, label });

  if (response.status !== 200) {
    throw await failure({ response, label });
  }

  return parse({ response, schema: buildSchema, label });
};

export const readBuildLogs = async ({
  client,
  target,
  buildId,
  offset,
}: {
  client: AppClient;
  target: AppTarget;
  buildId: string;
  offset: number;
}) => {
  const label = 'Reading the build log';
  const path = `${applicationPath(target)}/builds/${buildId}/logs?offset=${offset}`;
  const response = await send({ client, method: 'GET', path, body: undefined, label });

  if (response.status !== 200) {
    throw await failure({ response, label });
  }

  return parse({ response, schema: buildLogsSchema, label });
};
