import { z } from 'zod';
import {
  assertTarget,
  type DatabaseAccessScope,
  formatAddress,
  formatTime,
  sendDatabaseAccessRequest,
  warn,
} from './database-access-request.js';
import { waitUntilReachable } from './database-reachability.js';
import { createStatusLine } from './terminal-progress.js';

const TEMPORARY_ACCESS_PATH = 'temporary-accesses';
const PLAIN_PROGRESS_INTERVAL_SECONDS = 5;

const grantedAccessSchema = z.object({ id: z.uuid(), address: z.string(), expiresAt: z.iso.datetime() });
const endpointSchema = z.object({ hostname: z.hostname(), port: z.number().int().min(1).max(65535) });
const openedSchema = z.discriminatedUnion('status', [
  endpointSchema.extend({ status: z.enum(['OPENED', 'RENEWED']), access: grantedAccessSchema }),
  endpointSchema.extend({ status: z.enum(['ALREADY_ALLOWED', 'NOT_REQUIRED']), access: z.null() }),
]);
const closedSchema = z.object({ closedCount: z.number().int().min(0) });

const closeOwnAccess = ({ scope }: { scope: DatabaseAccessScope }) =>
  sendDatabaseAccessRequest({
    scope,
    method: 'DELETE',
    path: TEMPORARY_ACCESS_PATH,
    userTokenHint: null,
    body: undefined,
    expectedStatus: 200,
    schema: closedSchema,
    lostResponse: 'The RDC API did not respond. Run the command again; repeating it is safe.',
  });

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
const closeAfterFailure = async ({ scope, until }: { scope: DatabaseAccessScope; until: string }) => {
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
}: DatabaseAccessScope & { durationMinutes: number; waitTimeoutMs: number }) => {
  assertTarget(scope);

  const { kind, database, signal } = scope;
  const result = await sendDatabaseAccessRequest({
    scope,
    method: 'POST',
    path: TEMPORARY_ACCESS_PATH,
    userTokenHint: null,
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

export const revokeDatabaseAccess = async (scope: DatabaseAccessScope) => {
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
