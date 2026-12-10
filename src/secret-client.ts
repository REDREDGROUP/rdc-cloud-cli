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

const knownMessages: Record<string, string> = {
  IAM_PERMISSION_DENIED: 'You do not have the Envault permission for this action. Ask a workspace administrator.',
  ENVAULT_ENVIRONMENT_NOT_FOUND: 'Envault group or environment not found. Check --scope, --group and --environment.',
  SECRET_REVISION_CONFLICT: 'Another change updated one of these keys. Check rdc secret history and try again.',
  SECRET_NAME_EXISTS: 'A live key already uses this name. Delete or rename it first, or run the command again.',
  SECRET_NOT_FOUND: 'One of these keys was not found in the selected environment. Nothing was changed.',
  SECRET_VERSION_UNAVAILABLE: 'The earlier value is no longer stored. Values are kept for 90 days.',
  ENVAULT_CHANGE_NOT_FOUND: 'Change not found in the selected environment. Check rdc secret history.',
  ENVAULT_CHANGE_NOT_REVERTIBLE: 'This change cannot be reverted.',
  ENVAULT_INHERITED_KEY_CONFLICT:
    'A key with this name already comes from a connected shared environment. Change it there or use another name.',
  RESOURCE_REFERENCE_PERMISSION_DENIED: 'A value references a resource field you do not have permission to read.',
  RESOURCE_REFERENCE_NOT_FOUND: 'A value references a resource that does not exist.',
  RESOURCE_REFERENCE_INVALID: 'A value contains an invalid resource reference.',
  ENVAULT_REFERENCE_NOT_FOUND: 'A value references a shared secret that does not exist.',
  ENVAULT_REFERENCE_INVALID: 'A value contains an invalid shared secret reference.',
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
    body?: Record<string, unknown>;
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

      const message = code ? knownMessages[code] : undefined;
      if (message) {
        throw new Error(message);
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
