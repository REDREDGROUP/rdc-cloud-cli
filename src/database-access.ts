import { z } from 'zod';
import { readErrorDetail, sendAuthorizedRequest, withPermissionGuidance } from './api-request.js';
import { type DatabaseKind, databaseLabels } from './database-api.js';
import { waitUntilReachable } from './database-reachability.js';
import { assertProjectUuid } from './project-option.js';
import { requestCredentials } from './request-credentials.js';
import { assertResourceArgument } from './resource-argument.js';
import { createStatusLine } from './terminal-progress.js';

const REQUEST_TIMEOUT_MS = 30000;
const PLAIN_PROGRESS_INTERVAL_SECONDS = 5;

type AccessScope = {
  kind: DatabaseKind;
  database: string;
  project: string;
  apiUrl: string | undefined;
  json: boolean;
  debug: boolean;
  signal: AbortSignal;
};

const grantedAccessSchema = z.object({ id: z.uuid(), address: z.string(), expiresAt: z.iso.datetime() });
const endpointSchema = z.object({ hostname: z.hostname(), port: z.number().int().min(1).max(65535) });
const openedSchema = z.discriminatedUnion('status', [
  endpointSchema.extend({ status: z.enum(['OPENED', 'RENEWED']), access: grantedAccessSchema }),
  endpointSchema.extend({ status: z.enum(['ALREADY_ALLOWED', 'NOT_REQUIRED']), access: z.null() }),
]);
const closedSchema = z.object({ closedCount: z.number().int().min(0) });

const knownErrors: Record<string, string> = {
  RELATIONAL_DATABASE_NOT_FOUND: 'No relational database with this UUID or name was found in the project.',
  MEMORY_STORE_NOT_FOUND: 'No memory database with this UUID or name was found in the project.',
  DATABASE_NOT_ACTIVE: 'The database is not running. Start it and try again.',
  DATABASE_EXTERNAL_ACCESS_DISABLED:
    'The database has no external hostname. Enable it under Connection in Console and try again.',
  CLIENT_ADDRESS_UNAVAILABLE: 'Your public IP address could not be determined, so nothing was changed.',
  TEMPORARY_ACCESS_LIMIT_REACHED:
    'The database already has the maximum number of temporary accesses. Revoke one in Console or wait until one expires.',
};

const sendAccessRequest = async <T>({
  scope,
  method,
  body,
  expectedStatus,
  schema,
  lostResponse,
}: {
  scope: AccessScope;
  method: 'POST' | 'DELETE';
  body: unknown;
  expectedStatus: number;
  schema: z.ZodType<T>;
  lostResponse: string;
}) => {
  const credentials = await requestCredentials(scope.apiUrl);
  const collection = databaseLabels[scope.kind].path;
  const response = await sendAuthorizedRequest({
    endpoint: credentials.endpoint,
    token: credentials.token,
    path: `/v1/projects/${scope.project}/databases/${collection}/${encodeURIComponent(scope.database)}/temporary-accesses`,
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

const closeOwnAccess = ({ scope }: { scope: AccessScope }) =>
  sendAccessRequest({
    scope,
    method: 'DELETE',
    body: undefined,
    expectedStatus: 200,
    schema: closedSchema,
    lostResponse: 'The RDC API did not respond. Run the command again; repeating it is safe.',
  });

const assertTarget = ({ kind, database, project }: AccessScope) => {
  assertResourceArgument({
    value: database,
    error: `Specify the ${databaseLabels[kind].title} UUID or name (1-100 characters).`,
  });
  assertProjectUuid({ project });
};

const formatTime = ({ expiresAt }: { expiresAt: string }) => `${new Date(expiresAt).toISOString().slice(11, 16)} UTC`;

const formatAddress = ({ address }: { address: string }) => address.replace(/\/(32|128)$/, '');

const warn = (message: string) => {
  process.stderr.write(`Warning: ${message}\n`);
};

const createWaitProgress = ({ text }: { text: string }) => {
  const isTerminal = process.stderr.isTTY === true;
  const line = createStatusLine();
  let nextPlainLine = 0;

  return {
    report: (elapsedSeconds: number) => {
      const message = `${text} ${elapsedSeconds}s`;
      line.update(message);

      if (isTerminal) {
        line.start(message);
      } else if (elapsedSeconds >= nextPlainLine) {
        process.stderr.write(`${message}\n`);
        nextPlainLine = elapsedSeconds + PLAIN_PROGRESS_INTERVAL_SECONDS;
      }
    },
    stop: line.stop,
  };
};

// The caller's signal may already be aborted, so closing uses its own.
const closeAfterFailure = async ({ scope, until }: { scope: AccessScope; until: string }) => {
  try {
    await closeOwnAccess({ scope: { ...scope, signal: new AbortController().signal } });
  } catch {
    warn(`The temporary access could not be closed. It ends at ${until}.`);
  }
};

export const allowDatabaseAccess = async ({
  durationMinutes,
  waitTimeoutMs,
  ...scope
}: AccessScope & { durationMinutes: number; waitTimeoutMs: number }) => {
  assertTarget(scope);

  const { kind, database, signal } = scope;
  const result = await sendAccessRequest({
    scope,
    method: 'POST',
    body: { durationMinutes },
    expectedStatus: 201,
    schema: openedSchema,
    lostResponse: `Access may be open for up to ${durationMinutes} minutes. Close it with: rdc ${kind} revoke`,
  });

  if (result.access === null) {
    if (result.status === 'ALREADY_ALLOWED') {
      warn(`Your IP address is already allowed permanently on ${database}. Nothing was added.`);
    } else {
      warn(`The IP allowlist of ${database} is off, so every address can connect. Nothing was added.`);
    }

    if (scope.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }

    return;
  }

  const address = formatAddress(result.access);
  const until = formatTime(result.access);
  const isRenewed = result.status === 'RENEWED';

  if (isRenewed) {
    warn(`${address} already has temporary access to ${database}. Its expiry was updated to ${until}.`);
  }

  const progress = createWaitProgress({ text: `Waiting for ${database} to accept ${address}...` });

  try {
    const isReachable = await waitUntilReachable({
      kind,
      hostname: result.hostname,
      port: result.port,
      timeoutMs: waitTimeoutMs,
      onWait: progress.report,
      debug: scope.debug,
      signal,
    });

    if (!isReachable) {
      throw new Error(
        `${database} did not accept a connection within ${Math.round(waitTimeoutMs / 1000)} seconds. The allowed address is ${address}; check whether your database traffic leaves from another address, for example through a VPN or proxy.`,
      );
    }
  } catch (error) {
    progress.stop();

    // A renewed access may still be used by the job that opened it.
    if (!isRenewed) {
      await closeAfterFailure({ scope, until });
    }

    throw error;
  }

  progress.stop();

  const output = scope.json ? JSON.stringify(result) : `${address} can connect to ${database} until ${until}.`;

  process.stdout.write(`${output}\n`);
};

export const revokeDatabaseAccess = async (scope: AccessScope) => {
  assertTarget(scope);

  const result = await closeOwnAccess({ scope });

  if (scope.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const message =
    result.closedCount === 0
      ? `You have no temporary access to ${scope.database} from this IP address.`
      : `Temporary access to ${scope.database} revoked. New connections from this IP address are refused within a few seconds.`;

  process.stdout.write(`${message}\n`);
};
