import { setTimeout as sleep } from 'node:timers/promises';
import open from 'open';
import { z } from 'zod';
import type { secretClient } from './secret-client.js';

const approvalSchema = z.object({
  approvalCode: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  requestId: z.uuid(),
  userCode: z.string().regex(/^[BCDFGHJKLMNPQRSTVWXZ2-9]{4}-[BCDFGHJKLMNPQRSTVWXZ2-9]{4}$/),
  verificationUri: z.url(),
  expiresIn: z.number().int().positive().max(600),
  interval: z.number().int().positive().max(30),
});
const statusSchema = z.object({ state: z.enum(['pending', 'approved', 'denied', 'expired']) });

const isAllowedApprovalUrl = ({ url, requestId }: { url: URL; requestId: string }) => {
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const secure = url.protocol === 'https:' || (loopback && url.protocol === 'http:');

  const hasNoCredentials = !url.username && !url.password && !url.hash;
  const isApprovalPath = url.pathname === '/envault/approve';
  const isOnlyThisRequest = url.searchParams.get('request') === requestId && [...url.searchParams.keys()].length === 1;
  const isAllowed = secure && hasNoCredentials && isApprovalPath && isOnlyThisRequest;

  return isAllowed;
};

/**
 * Asks for confirmation, opens the approval page and waits for the decision.
 * Returns the one-use approval code; it is never printed.
 */
export const requestApproval = async ({
  client,
  workspaceId,
  group,
  environment,
  signal,
}: {
  client: Awaited<ReturnType<typeof secretClient>>;
  workspaceId: string;
  group: string;
  environment: string;
  signal: AbortSignal;
}) => {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error(
      `${group}/${environment} has protection rules and requires your approval. Run the command in an interactive terminal.`,
    );
  }

  const { confirm } = await import('@inquirer/prompts');
  const isConfirmed = await confirm(
    {
      message: `${group}/${environment} has protection rules. Confirm your identity in the browser to continue?`,
      default: false,
    },
    { signal, output: process.stderr },
  );
  if (!isConfirmed) {
    throw new Error('Cancelled. Nothing was run.');
  }

  const approval = await client.request({
    path: `/v1/workspaces/${workspaceId}/envault/approvals`,
    method: 'POST',
    body: { group, environment },
    schema: approvalSchema,
  });
  const url = new URL(approval.verificationUri);
  if (!isAllowedApprovalUrl({ url, requestId: approval.requestId })) {
    throw new Error('Invalid approval URL returned by the API.');
  }

  console.error(`Open ${url.href}`);
  console.error(`Confirmation code: ${approval.userCode}`);
  console.error('Approve only if the browser shows the same code.');
  try {
    await open(url.href, { wait: false });
  } catch {
    console.error('Unable to open your browser. Open the URL above manually.');
  }

  const deadline = Date.now() + approval.expiresIn * 1000;
  while (Date.now() < deadline) {
    await sleep(approval.interval * 1000, undefined, { signal });
    const { state } = await client.request({
      path: `/v1/workspaces/${workspaceId}/envault/approvals/status`,
      method: 'POST',
      body: { approvalCode: approval.approvalCode },
      schema: statusSchema,
    });
    if (state === 'approved') {
      console.error('Approved.');
      return approval.approvalCode;
    }

    if (state === 'denied') {
      throw new Error('Approval was rejected. Nothing was run.');
    }

    if (state === 'expired') {
      break;
    }
  }

  throw new Error('Approval request expired. Run the command again.');
};
