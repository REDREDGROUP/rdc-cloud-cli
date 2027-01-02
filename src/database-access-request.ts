import type { z } from 'zod';
import { readErrorDetail, sendAuthorizedRequest, withPermissionGuidance } from './api-request.js';
import { type DatabaseKind, databaseLabels } from './database-api.js';
import { assertProjectUuid } from './project-option.js';
import { assertUserToken, requestCredentials } from './request-credentials.js';
import { assertResourceArgument } from './resource-argument.js';

const REQUEST_TIMEOUT_MS = 30000;

export type DatabaseAccessScope = {
  kind: DatabaseKind;
  database: string;
  project: string;
  apiUrl: string | undefined;
  json: boolean;
  debug: boolean;
  signal: AbortSignal;
};

const knownErrors: Record<string, string> = {
  RELATIONAL_DATABASE_NOT_FOUND: 'No relational database with this UUID or name was found in the project.',
  MEMORY_STORE_NOT_FOUND: 'No memory database with this UUID or name was found in the project.',
  DATABASE_NOT_ACTIVE: 'The database is not running. Start it and try again.',
  DATABASE_EXTERNAL_ACCESS_DISABLED:
    'The database has no external hostname. Enable it under Connection in Console and try again.',
  CLIENT_ADDRESS_UNAVAILABLE: 'Your public IP address could not be determined, so nothing was changed.',
  TEMPORARY_ACCESS_LIMIT_REACHED:
    'The database already has the maximum number of temporary accesses. Revoke one in Console or wait until one expires.',
  FIREWALL_POLICY_CIDR_INVALID:
    'Use an IP address or a CIDR range for --ip, for example 203.0.113.10 or 203.0.113.0/24.',
  IP_ALLOWLIST_DISABLED:
    'The IP allowlist is off, so every address can already connect. The first entry would block all others; turn the allowlist on under Firewall Policy in Console.',
  IP_ALLOWLIST_ENTRY_LIMIT_REACHED:
    'The IP allowlist has the maximum number of entries. Remove one, or allow the address for a limited time with --expire.',
  IP_ALLOWLIST_ENTRY_NOT_FOUND: 'No saved entry has exactly this address. List the entries with the allowlist command.',
  IP_ALLOWLIST_RANGE_UNRESTRICTED:
    'This range allows every address, so nothing was saved. Use the address or range that needs access.',
  IP_ALLOWLIST_LAST_ENTRY:
    'This is the last entry. Without it every address could connect. Change the allowlist under Firewall Policy in Console.',
};

export const sendDatabaseAccessRequest = async <T>({
  scope,
  method,
  path,
  userTokenHint,
  body,
  expectedStatus,
  schema,
  lostResponse,
}: {
  scope: DatabaseAccessScope;
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  userTokenHint: string | null;
  body: unknown;
  expectedStatus: number;
  schema: z.ZodType<T>;
  lostResponse: string;
}) => {
  const credentials = await requestCredentials(scope.apiUrl);

  if (userTokenHint !== null) {
    assertUserToken({ isServiceAccount: credentials.isServiceAccount, hint: userTokenHint });
  }

  const collection = databaseLabels[scope.kind].path;
  const response = await sendAuthorizedRequest({
    endpoint: credentials.endpoint,
    token: credentials.token,
    path: `/v1/projects/${scope.project}/databases/${collection}/${encodeURIComponent(scope.database)}/${path}`,
    method,
    body,
    headers: {},
    timeoutMs: REQUEST_TIMEOUT_MS,
    debug: scope.debug,
    signal: scope.signal,
  }).catch(() => {
    scope.signal.throwIfAborted();
    throw new Error(lostResponse);
  });

  if (response.status !== expectedStatus) {
    const { code, requiredPermission, suggestedRoles } = await readErrorDetail(response);
    const knownError = code === null ? undefined : knownErrors[code];
    const detail = code === null ? `HTTP ${response.status}` : `HTTP ${response.status}, ${code}`;
    const message = knownError ? `${knownError} (${code})` : `Request failed (${detail}).`;

    throw new Error(withPermissionGuidance({ message, requiredPermission, suggestedRoles }));
  }

  const parsed = schema.safeParse(await response.json().catch(() => null));

  if (!parsed.success) {
    throw new Error(`Unexpected response from the RDC API. ${lostResponse}`);
  }

  return parsed.data;
};

export const assertTarget = ({ kind, database, project }: DatabaseAccessScope) => {
  assertResourceArgument({
    value: database,
    error: `Specify the ${databaseLabels[kind].title} UUID or name (1-100 characters).`,
  });
  assertProjectUuid({ project });
};

export const formatTime = ({ expiresAt }: { expiresAt: string }) =>
  `${new Date(expiresAt).toISOString().slice(11, 16)} UTC`;

export const formatAddress = ({ address }: { address: string }) => address.replace(/\/(32|128)$/, '');

export const warn = (message: string) => {
  process.stderr.write(`Warning: ${message}\n`);
};
