import { userAgent } from './user-agent.js';

const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,99}$/;
// Server text reaches the terminal, so only catalog-shaped names are printed.
const PERMISSION_PATTERN = /^[a-z_]{1,40}(?:\.[a-z_]{1,40}){1,4}$/;
const ROLE_PATTERN = /^roles\/[a-z_]{1,40}(?:\.[A-Za-z_]{1,40})?$/;
const MAX_SUGGESTED_ROLES = 3;

export const writeDebug = ({ debug, message }: { debug: boolean; message: string }) => {
  if (debug) {
    process.stderr.write(`rdc debug: ${message}\n`);
  }
};

const requestApi = async ({ url, init, debug }: { url: string; init: RequestInit; debug: boolean }) => {
  const method = init.method ?? 'GET';
  const path = new URL(url).pathname;
  const startedAt = performance.now();

  try {
    const response = await fetch(url, init);
    const durationMs = Math.round(performance.now() - startedAt);

    writeDebug({ debug, message: `${method} ${path} -> ${response.status} (${durationMs} ms)` });

    return response;
  } catch (error) {
    const durationMs = Math.round(performance.now() - startedAt);

    writeDebug({ debug, message: `${method} ${path} -> no response (${durationMs} ms)` });

    throw error;
  }
};

/** Sends one authenticated JSON request. Redirects are refused so the token never follows one. */
export const sendAuthorizedRequest = ({
  endpoint,
  token,
  path,
  method,
  body,
  headers,
  timeoutMs,
  debug,
  signal,
}: {
  endpoint: string;
  token: string;
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body: unknown;
  headers: Record<string, string>;
  timeoutMs: number;
  debug: boolean;
  signal: AbortSignal;
}) => {
  const hasBody = body !== undefined;
  const contentType: Record<string, string> = hasBody ? { 'Content-Type': 'application/json' } : {};

  return requestApi({
    url: `${endpoint}${path}`,
    init: {
      method,
      headers: { ...headers, ...contentType, Authorization: `Bearer ${token}`, 'User-Agent': userAgent },
      body: hasBody ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      redirect: 'error',
      cache: 'no-store',
    },
    debug,
  });
};

export const readErrorDetail = async (response: Response) => {
  const body: unknown = await response.json().catch(() => null);
  const isObject = typeof body === 'object' && body !== null;
  const message: unknown = isObject ? Reflect.get(body, 'message') : null;
  const permission: unknown = isObject ? Reflect.get(body, 'requiredPermission') : null;
  const roles: unknown = isObject ? Reflect.get(body, 'suggestedRoles') : null;
  const isErrorCode = typeof message === 'string' && ERROR_CODE_PATTERN.test(message);
  const isPermission = typeof permission === 'string' && PERMISSION_PATTERN.test(permission);
  const roleList = Array.isArray(roles) ? roles.slice(0, MAX_SUGGESTED_ROLES) : [];
  const suggestedRoles = roleList.filter((role): role is string => typeof role === 'string' && ROLE_PATTERN.test(role));

  return {
    code: isErrorCode ? message : null,
    requiredPermission: isPermission ? permission : null,
    suggestedRoles,
  };
};

const getPermissionGuidance = ({
  requiredPermission,
  suggestedRoles,
}: {
  requiredPermission: string;
  suggestedRoles: string[];
}) => {
  const missing = `Missing permission: ${requiredPermission}.`;

  if (suggestedRoles.length === 0) {
    return `${missing} Ask a workspace or project admin to grant a role that includes it.`;
  }

  return `${missing} Roles that include it, narrowest first: ${suggestedRoles.join(', ')}. Ask a workspace or project admin to grant one.`;
};

export const withPermissionGuidance = ({
  message,
  requiredPermission,
  suggestedRoles,
}: {
  message: string;
  requiredPermission: string | null;
  suggestedRoles: string[];
}) => {
  if (requiredPermission === null) {
    return message;
  }

  return `${message} ${getPermissionGuidance({ requiredPermission, suggestedRoles })}`;
};
