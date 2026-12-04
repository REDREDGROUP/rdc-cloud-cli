import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { requestApi, writeDebug } from './api-request.js';
import { waitForOperation } from './container-operation-wait.js';
import { userAgent } from './user-agent.js';

const POLL_INTERVAL_MS = 2000;
const MAX_POLL_INTERVAL_MS = 10000;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_CONSECUTIVE_READ_FAILURES = 3;

const logPageSchema = z.object({
  lines: z.array(z.string()),
  cursor: z.string().regex(/^\d{1,7}$/),
  available: z.boolean(),
  complete: z.boolean(),
  operationStatus: z.string().min(1),
});

type LogPageResult = { page: z.infer<typeof logPageSchema> } | { failure: string } | { unsupported: true };

type FollowRequest = {
  endpoint: string;
  token: string;
  project: string;
  operationId: string;
  timeoutSeconds: number;
  signal: AbortSignal;
  debug: boolean;
};

const readLogPage = async ({
  endpoint,
  token,
  project,
  operationId,
  cursor,
  signal,
  debug,
}: Omit<FollowRequest, 'timeoutSeconds'> & { cursor: string }): Promise<LogPageResult> => {
  const query = new URLSearchParams({ after: cursor });
  const response = await requestApi({
    url: `${endpoint}/v1/projects/${project}/operations/${operationId}/deployment-logs?${query}`,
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

  if (response.status === 404) {
    return { unsupported: true };
  }

  const isRetryableStatus = response.status === 429 || response.status >= 500;

  if (isRetryableStatus) {
    return { failure: `HTTP ${response.status}` };
  }

  if (response.status !== 200) {
    throw new Error(
      `Could not read the deployment logs (HTTP ${response.status}). The operation continues; check Console.`,
    );
  }

  const parsed = logPageSchema.safeParse(await response.json().catch(() => null));

  if (!parsed.success) {
    throw new Error('Invalid deployment logs response. The operation continues; check Console.');
  }

  return { page: parsed.data };
};

const getRemainingSeconds = (deadline: number) => Math.max(10, Math.ceil((deadline - Date.now()) / 1000));

// Logs are best effort: unsupported or failing reads fall back to status polling, never to repeating the request.
export const followDeploymentLogs = async ({
  endpoint,
  token,
  project,
  operationId,
  timeoutSeconds,
  signal,
  debug,
}: FollowRequest) => {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let cursor = '0';
  let consecutiveFailures = 0;
  let lastStatus = 'PENDING';
  const waitForStatus = () =>
    waitForOperation({
      endpoint,
      token,
      project,
      operationId,
      timeoutSeconds: getRemainingSeconds(deadline),
      signal,
      debug,
    });

  while (true) {
    const result = await readLogPage({ endpoint, token, project, operationId, cursor, signal, debug });

    if ('unsupported' in result) {
      process.stderr.write('Deployment logs are not available from this server. Waiting for the operation status...\n');

      return waitForStatus();
    }

    if ('failure' in result) {
      consecutiveFailures += 1;

      if (consecutiveFailures === 1) {
        process.stderr.write(`Deployment logs are temporarily unavailable (${result.failure}). Retrying...\n`);
      }

      if (consecutiveFailures >= MAX_CONSECUTIVE_READ_FAILURES) {
        process.stderr.write('Deployment logs are still unavailable. Waiting for the operation status...\n');

        return waitForStatus();
      }
    } else {
      const { page } = result;
      const isStatusChange = page.operationStatus !== lastStatus;

      if (isStatusChange) {
        writeDebug({ debug, message: `operation ${operationId} status ${page.operationStatus}` });
      }

      for (const line of page.lines) {
        process.stdout.write(`${line}\n`);
      }

      consecutiveFailures = 0;
      cursor = page.cursor;
      lastStatus = page.operationStatus;

      if (page.complete) {
        return page.operationStatus;
      }
    }

    const delayMs = Math.min(POLL_INTERVAL_MS * 2 ** consecutiveFailures, MAX_POLL_INTERVAL_MS);
    const hasTimedOut = Date.now() + delayMs > deadline;

    if (hasTimedOut) {
      throw new Error(
        `Operation ${operationId} is still ${lastStatus} after ${timeoutSeconds} seconds. It continues in the background; check Console.`,
      );
    }

    await sleep(delayMs, undefined, { signal });
  }
};
