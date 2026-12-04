import { z } from 'zod';
import { requestCredentials } from './request-credentials.js';
import { userAgent } from './user-agent.js';

/** The environment has protection rules; the user must approve this export by authenticating again. */
export class EnvaultApprovalRequiredError extends Error {
  constructor() {
    super('This environment has protection rules and requires your approval.');
    this.name = 'EnvaultApprovalRequiredError';
  }
}

const forbiddenMessages: Record<string, string> = {
  ENVAULT_IP_NOT_ALLOWED:
    'Your IP address is not allowed to access this environment. Contact your workspace administrator.',
  ENVAULT_CLIENT_IP_UNVERIFIED: 'Unable to verify your IP address. Contact your administrator.',
  ENVAULT_APPROVAL_INVALID: 'The approval is invalid, expired or already used. Run the command again.',
};

export const secretClient = async ({ apiUrl, signal }: { apiUrl?: string; signal: AbortSignal }) => {
  const credentials = await requestCredentials(apiUrl);
  const endpoint = credentials.endpoint;
  const request = async <T>({
    path,
    schema,
    method = 'GET',
    body,
    headers = {},
  }: {
    path: string;
    schema: z.ZodType<T>;
    method?: string;
    body?: Record<string, string>;
    headers?: Record<string, string>;
  }) => {
    const contentType: Record<string, string> = body ? { 'Content-Type': 'application/json' } : {};
    const response = await fetch(`${endpoint}${path}`, {
      method,
      headers: {
        ...headers,
        ...contentType,
        Authorization: `Bearer ${credentials.token}`,
        'User-Agent': userAgent,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      redirect: 'error',
      cache: 'no-store',
    }).catch(() => {
      signal.throwIfAborted();
      throw new Error('Developer API request failed. Check your connection and try again.');
    });
    if (!response.ok) {
      const errorBody: unknown = await response.json().catch(() => null);
      const error = z.object({ message: z.string() }).safeParse(errorBody);
      const code = error.success ? error.data.message : null;
      if (response.status === 403 && code === 'ENVAULT_APPROVAL_REQUIRED') {
        throw new EnvaultApprovalRequiredError();
      }

      const known = response.status === 403 && code ? forbiddenMessages[code] : undefined;
      if (known) {
        throw new Error(known);
      }

      if (response.status === 429 && code === 'ENVAULT_APPROVAL_RATE_LIMITED') {
        throw new Error('Too many approval requests. Wait a minute and try again.');
      }

      throw new Error(`Secret request failed (HTTP ${response.status}). Check login, scope and Envault permissions.`);
    }
    try {
      return schema.parse(await response.json());
    } catch {
      throw new Error('Invalid Developer API response.');
    }
  };
  const isServiceAccount = credentials.isServiceAccount;
  return { endpoint, isServiceAccount, request };
};
