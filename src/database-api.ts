import { z } from 'zod';
import { getPermissionGuidance, readErrorDetail, requestApi } from './api-request.js';
import { requestCredentials, SERVICE_ACCOUNT_TOKEN_UNSUPPORTED } from './request-credentials.js';
import { userAgent } from './user-agent.js';

export type DatabaseKind = 'rdb' | 'mdb';

const REQUEST_TIMEOUT_MS = 120000;

export const databaseLabels: Record<DatabaseKind, { title: string; path: string }> = {
  rdb: { title: 'relational database', path: 'relational-databases' },
  mdb: { title: 'memory database', path: 'memory-databases' },
};

export const optionsSchema = z.object({
  servers: z.array(z.object({ id: z.uuid(), name: z.string() })),
  plans: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      cpuCores: z.number(),
      memoryMb: z.number(),
      diskGb: z.number().nullable(),
      hourlyPrice: z.string(),
      monthlyEstimate: z.string(),
      currency: z.string(),
      serverIds: z.array(z.uuid()),
    }),
  ),
  versions: z.array(z.object({ id: z.uuid(), engine: z.string(), version: z.string(), isDefault: z.boolean() })),
});
export type DatabaseOptions = z.infer<typeof optionsSchema>;

export const proposalSchema = z.object({
  proposalId: z.uuid(),
  name: z.string(),
  serverId: z.uuid(),
  serverName: z.string(),
  planId: z.uuid(),
  planName: z.string(),
  cpuCores: z.number(),
  memoryMb: z.number(),
  diskGb: z.number().nullable(),
  versionId: z.uuid(),
  engine: z.string(),
  version: z.string(),
  hourlyPrice: z.string(),
  monthlyEstimate: z.string(),
  currency: z.string(),
  expiresAt: z.string(),
});
export type DatabaseProposal = z.infer<typeof proposalSchema>;

export const createdSchema = z.object({ accepted: z.literal(true), resourceId: z.uuid(), operationId: z.uuid() });

const knownErrors: Record<string, string> = {
  RESOURCE_NAME_CONFLICT: 'This name is already used in the workspace. Choose another name.',
  RESOURCE_CAPACITY_UNAVAILABLE: 'The selected server does not have enough capacity. Choose another server or plan.',
  PROVISIONING_PROPOSAL_PRICE_CHANGED: 'The price changed after the proposal. Run the command again to review it.',
  PROVISIONING_PROPOSAL_NOT_FOUND: 'The proposal expired or was not found. Run the command again.',
  PROVISIONING_PROPOSAL_IN_PROGRESS: 'This proposal is already being created. Check Console before retrying.',
  IAM_PERMISSION_DENIED: 'You do not have permission to create this resource in the project.',
  IAM_PROJECT_ACCESS_DENIED: 'You do not have access to this project.',
};

export const createDatabaseClient = async ({
  apiUrl,
  project,
  kind,
  debug,
  signal,
}: {
  apiUrl: string | undefined;
  project: string;
  kind: DatabaseKind;
  debug: boolean;
  signal: AbortSignal;
}) => {
  if (!z.uuid().safeParse(project).success) {
    throw new Error('Specify --project <project-uuid>, not a project slug.');
  }

  const credentials = await requestCredentials(apiUrl);

  if (credentials.isServiceAccount) {
    throw new Error(`${SERVICE_ACCOUNT_TOKEN_UNSUPPORTED} Sign in with rdc login to create resources.`);
  }

  const basePath = `${credentials.endpoint}/v1/projects/${project}/provisioning/${databaseLabels[kind].path}`;

  const request = async <T>({
    path,
    method,
    body,
    schema,
    status,
  }: {
    path: string;
    method: 'GET' | 'POST';
    body: unknown;
    schema: z.ZodType<T>;
    status: number;
  }) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${credentials.token}`, 'User-Agent': userAgent };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const response = await requestApi({
      url: `${basePath}${path}`,
      init: {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        redirect: 'error',
        cache: 'no-store',
      },
      debug,
    }).catch(() => {
      signal.throwIfAborted();
      throw new Error('The RDC API did not respond. Check Console before retrying a create request.');
    });

    if (response.status !== status) {
      const { code: errorCode, requiredPermission, suggestedRoles } = await readErrorDetail(response);
      const knownError = errorCode === null ? undefined : knownErrors[errorCode];
      const detail = errorCode === null ? `HTTP ${response.status}` : `HTTP ${response.status}, ${errorCode}`;
      const failure = knownError ? `${knownError} (${errorCode})` : `Request failed (${detail}).`;

      if (requiredPermission === null) {
        throw new Error(failure);
      }

      throw new Error(`${failure} ${getPermissionGuidance({ requiredPermission, suggestedRoles })}`);
    }

    const parsed = schema.safeParse(await response.json().catch(() => null));

    if (!parsed.success) {
      throw new Error('Unexpected response from the RDC API. Check Console before retrying.');
    }

    return parsed.data;
  };

  return { request, endpoint: credentials.endpoint, token: credentials.token };
};
