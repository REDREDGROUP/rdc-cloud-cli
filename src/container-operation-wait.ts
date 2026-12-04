import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { requestApi, writeDebug } from './api-request.js';
import { userAgent } from './user-agent.js';

const POLL_INTERVAL_MS = 3000;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_CONSECUTIVE_READ_FAILURES = 3;
const terminalStatuses = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

const operationSchema = z.object({ id: z.uuid(), status: z.string().min(1) });

type OperationReadResult = { status: string } | { failure: string };

const readOperation = async ({
  endpoint,
  token,
  project,
  operationId,
  signal,
  debug,
}: {
  endpoint: string;
  token: string;
  project: string;
  operationId: string;
  signal: AbortSignal;
  debug: boolean;
}): Promise<OperationReadResult> => {
  const response = await requestApi({
    url: `${endpoint}/v1/projects/${project}/operations/${operationId}`,
    init: {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': userAgent },
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      redirect: 'error',
      cache: 'no-store',
    },
    debug,
  }).catch(() => {
    signal.throwIfAborted();

    return null;
  });

  if (!response) {
    return { failure: 'network error' };
  }

  const isRetryableStatus = response.status >= 500;

  if (isRetryableStatus) {
    return { failure: `HTTP ${response.status}` };
  }

  if (response.status !== 200) {
    throw new Error(
      `Could not read the operation status (HTTP ${response.status}). The operation continues; check Console.`,
    );
  }

  const parsed = operationSchema.safeParse(await response.json().catch(() => null));

  if (!parsed.success || parsed.data.id !== operationId) {
    throw new Error('Invalid operation status response. The operation continues; check Console.');
  }

  return { status: parsed.data.status };
};

/**
 * Polls an accepted operation until it finishes or the timeout passes. Status reads are safe to repeat,
 * so transient failures are retried; the original mutation is never repeated.
 */
export const waitForOperation = async ({
  endpoint,
  token,
  project,
  operationId,
  timeoutSeconds,
  signal,
  debug,
}: {
  endpoint: string;
  token: string;
  project: string;
  operationId: string;
  timeoutSeconds: number;
  signal: AbortSignal;
  debug: boolean;
}) => {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let consecutiveFailures = 0;
  let lastStatus = 'PENDING';

  while (true) {
    const result = await readOperation({ endpoint, token, project, operationId, signal, debug });

    if ('failure' in result) {
      consecutiveFailures += 1;

      if (consecutiveFailures >= MAX_CONSECUTIVE_READ_FAILURES) {
        throw new Error(
          `Could not read the operation status (${result.failure}). The operation continues; check Console.`,
        );
      }
    } else {
      const isStatusChange = result.status !== lastStatus;

      if (isStatusChange) {
        writeDebug({ debug, message: `operation ${operationId} status ${result.status}` });
      }

      consecutiveFailures = 0;
      lastStatus = result.status;

      if (terminalStatuses.has(result.status)) {
        return result.status;
      }
    }

    const hasTimedOut = Date.now() + POLL_INTERVAL_MS > deadline;

    if (hasTimedOut) {
      throw new Error(
        `Operation ${operationId} is still ${lastStatus} after ${timeoutSeconds} seconds. It continues in the background; check Console.`,
      );
    }

    await sleep(POLL_INTERVAL_MS, undefined, { signal });
  }
};
