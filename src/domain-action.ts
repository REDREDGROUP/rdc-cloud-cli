import { z } from 'zod';
import { readErrorDetail, sendAuthorizedRequest, withPermissionGuidance } from './api-request.js';
import { confirmOrThrow } from './confirmation.js';
import { assertProjectUuid } from './project-option.js';
import { assertUserToken, requestCredentials } from './request-credentials.js';

export type DomainProduct = 'ce' | 'ca';

type DomainScope = {
  product: DomainProduct;
  resourceId: string;
  project: string;
  apiUrl: string | undefined;
  json: boolean;
  debug: boolean;
  signal: AbortSignal;
};

const REQUEST_TIMEOUT_MS = 30000;
const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const collections: Record<DomainProduct, string> = { ce: 'containers', ca: 'applications' };
const resourceLabels: Record<DomainProduct, string> = { ce: 'container', ca: 'application' };

const domainSchema = z.object({
  hostname: z.string(),
  type: z.string(),
  status: z.string(),
  targetPort: z.number().nullable(),
  cnameTarget: z.string().nullable(),
  // Absent from servers released before primary domains were reported.
  isPrimary: z.boolean().optional(),
  readiness: z
    .object({ state: z.string(), errorCode: z.string().nullable(), checkedAt: z.string().nullable() })
    .nullable(),
});
const domainListSchema = z.object({ items: z.array(domainSchema) });
const removedSchema = z.object({ deleted: z.literal(true) });

type Domain = z.infer<typeof domainSchema>;

const knownErrors: Record<string, string> = {
  CONTAINER_NAME_AMBIGUOUS: 'Multiple containers have this name in the project. Use the resource UUID.',
  APPLICATION_NAME_AMBIGUOUS: 'Multiple applications have this name in the project. Use the application UUID.',
  CONTAINER_NOT_FOUND: 'No container with this UUID or name was found in the project.',
  APPLICATION_NOT_FOUND: 'No application with this UUID or name was found in the project.',
  DOMAIN_ALREADY_EXISTS: 'This hostname is already registered.',
  DOMAIN_NOT_FOUND: 'The resource has no domain with this hostname. List its domains to check the spelling.',
  DOMAIN_RESERVED: 'This hostname belongs to the platform and cannot be added as a custom domain.',
  DEFAULT_DOMAIN_READ_ONLY: 'Platform addresses cannot be removed.',
  DOMAIN_AVAILABILITY_DEFAULT_ONLY:
    'Only the platform address can be turned on or off. Remove a custom domain instead.',
  DOMAIN_DISABLED: 'This domain is turned off.',
  DOMAIN_PORT_REQUIRED: 'This address has no port yet. Set one with: rdc ce domain set-port',
  DOMAIN_PRIMARY_UNSUPPORTED:
    'Only a connected custom domain can be the primary domain. Check it with the domain list.',
  DOMAIN_CHANGED: 'The domain changed while the request was running. List the domains and try again.',
};

const assertTarget = ({
  product,
  resourceId,
  project,
}: {
  product: DomainProduct;
  resourceId: string;
  project: string;
}) => {
  const isDotSegment = resourceId === '.' || resourceId === '..';
  const isValidResource = resourceId.length <= 100 && /\S/.test(resourceId) && !isDotSegment;

  if (!isValidResource) {
    throw new Error(`Specify the ${resourceLabels[product]} UUID or name (1-100 characters).`);
  }

  assertProjectUuid({ project });
};

const assertHostname = ({ hostname }: { hostname: string }) => {
  if (!HOSTNAME_PATTERN.test(hostname)) {
    throw new Error(
      'Specify the hostname in lowercase without a scheme, path, wildcard or trailing dot, for example shop.example.com.',
    );
  }
};

const getPath = ({ product, project, resourceId }: { product: DomainProduct; project: string; resourceId: string }) =>
  `/v1/projects/${project}/compute/${collections[product]}/${encodeURIComponent(resourceId)}/domains`;

const getReadinessLabel = ({ domain }: { domain: Domain }) => domain.readiness?.state ?? 'NOT_CHECKED';

const sendDomainRequest = async ({
  scope,
  method,
  suffix,
  body,
  expectedStatus,
  label,
}: {
  scope: DomainScope;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  suffix: string;
  body: unknown;
  expectedStatus: number;
  label: string;
}) => {
  const credentials = await requestCredentials(scope.apiUrl);

  assertUserToken({
    isServiceAccount: credentials.isServiceAccount === true,
    hint: 'Domain commands need a user login: run rdc login.',
  });

  const response = await sendAuthorizedRequest({
    endpoint: credentials.endpoint,
    token: credentials.token,
    path: `${getPath(scope)}${suffix}`,
    method,
    body,
    headers: {},
    timeoutMs: REQUEST_TIMEOUT_MS,
    debug: scope.debug,
    signal: scope.signal,
  }).catch(() => {
    scope.signal.throwIfAborted();
    throw new Error(`${label} response unavailable. List the domains to see whether the change was applied.`);
  });

  if (response.status === expectedStatus) {
    const result: unknown = await response.json().catch(() => null);

    return result;
  }

  const failure = await readErrorDetail(response);
  const knownError = failure.code === null ? undefined : knownErrors[failure.code];

  if (knownError) {
    throw new Error(`${knownError} (${failure.code})`);
  }

  const detail = failure.code === null ? `HTTP ${response.status}` : `HTTP ${response.status}, ${failure.code}`;
  const message = `${label} request failed (${detail}).`;

  throw new Error(
    withPermissionGuidance({
      message,
      requiredPermission: failure.requiredPermission,
      suggestedRoles: failure.suggestedRoles,
    }),
  );
};

const parseDomain = ({ result, label }: { result: unknown; label: string }) => {
  const parsed = domainSchema.safeParse(result);

  if (!parsed.success) {
    throw new Error(`Invalid ${label} response. List the domains to see whether the change was applied.`);
  }

  return parsed.data;
};

const writeJson = (value: unknown) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

const formatTable = ({ domains }: { domains: Domain[] }) => {
  const header = ['HOSTNAME', 'TYPE', 'STATUS', 'PORT', 'PRIMARY', 'CONNECTION', 'CNAME TARGET'];
  const rows = domains.map((domain) => [
    domain.hostname,
    domain.type,
    domain.status,
    domain.targetPort === null ? '-' : String(domain.targetPort),
    domain.isPrimary === true ? 'yes' : '-',
    getReadinessLabel({ domain }),
    domain.cnameTarget ?? '-',
  ]);
  const table = [header, ...rows];
  const widths = header.map((_, column) => Math.max(...table.map((row) => (row[column] ?? '').length)));

  return table
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
};

/** Prints the platform address and custom domains of a container or application. */
export const listDomains = async (scope: DomainScope) => {
  assertTarget(scope);

  const result = await sendDomainRequest({
    scope,
    method: 'GET',
    suffix: '',
    body: undefined,
    expectedStatus: 200,
    label: 'Domain list',
  });
  const parsed = domainListSchema.safeParse(result);

  if (!parsed.success) {
    throw new Error('Invalid domain list response.');
  }

  if (scope.json) {
    writeJson(parsed.data);
    return;
  }

  if (parsed.data.items.length === 0) {
    process.stdout.write('No domains.\n');
    return;
  }

  process.stdout.write(`${formatTable({ domains: parsed.data.items })}\n`);
};

/** Adds a custom domain and prints the CNAME record the user must create. The request is never retried. */
export const addDomain = async ({
  hostname,
  port,
  ...scope
}: DomainScope & { hostname: string; port: number | null }) => {
  assertTarget(scope);
  assertHostname({ hostname });

  const isPortMissing = scope.product === 'ce' && port === null;

  if (isPortMissing) {
    throw new Error('Specify --port <port>: the internal HTTP port of your application, for example 3000.');
  }

  const body = port === null ? { hostname } : { hostname, port };
  const result = await sendDomainRequest({
    scope,
    method: 'POST',
    suffix: '',
    body,
    expectedStatus: 201,
    label: 'Domain add',
  });
  const domain = parseDomain({ result, label: 'domain add' });

  if (scope.json) {
    writeJson(domain);
    return;
  }

  const record =
    domain.cnameTarget === null
      ? ''
      : `Create this record at your DNS provider:\n  CNAME  ${domain.hostname}  ->  ${domain.cnameTarget}\n`;

  process.stdout.write(
    `Domain added: ${domain.hostname}\n${record}The domain connects after the record resolves. Check it with: rdc ${scope.product} domain list\n`,
  );
};

/** Removes a custom domain after a confirmation. The hostname stops serving the resource at once. */
export const removeDomain = async ({ hostname, yes, ...scope }: DomainScope & { hostname: string; yes: boolean }) => {
  assertTarget(scope);
  assertHostname({ hostname });

  if (!yes) {
    await confirmOrThrow({
      message: `Remove ${hostname} from ${scope.resourceId}? The hostname stops serving it at once.`,
      nonInteractiveError: 'Removing a domain needs confirmation. Pass --yes to remove it without a prompt.',
      cancelledError: 'Domain removal cancelled.',
      signal: scope.signal,
    });
  }

  const result = await sendDomainRequest({
    scope,
    method: 'DELETE',
    suffix: `/${encodeURIComponent(hostname)}`,
    body: undefined,
    expectedStatus: 200,
    label: 'Domain remove',
  });
  const parsed = removedSchema.safeParse(result);

  if (!parsed.success) {
    throw new Error('Invalid domain remove response. List the domains to see whether the change was applied.');
  }

  if (scope.json) {
    writeJson({ deleted: true, hostname });
    return;
  }

  process.stdout.write(`Domain removed: ${hostname}\n`);
};

/** Requests a new connection check and prints the latest observed state. The check finishes later. */
export const verifyDomain = async ({ hostname, ...scope }: DomainScope & { hostname: string }) => {
  assertTarget(scope);
  assertHostname({ hostname });

  const result = await sendDomainRequest({
    scope,
    method: 'POST',
    suffix: `/${encodeURIComponent(hostname)}/verify`,
    body: undefined,
    expectedStatus: 200,
    label: 'Domain verify',
  });
  const domain = parseDomain({ result, label: 'domain verify' });

  if (scope.json) {
    writeJson(domain);
    return;
  }

  process.stdout.write(
    `Check requested for ${domain.hostname}. Current connection: ${getReadinessLabel({ domain })}.\nThe check finishes later. See the result with: rdc ${scope.product} domain list\n`,
  );
};

export const setDomainPort = async ({ hostname, port, ...scope }: DomainScope & { hostname: string; port: number }) => {
  assertTarget(scope);
  assertHostname({ hostname });

  const result = await sendDomainRequest({
    scope,
    method: 'PATCH',
    suffix: `/${encodeURIComponent(hostname)}`,
    body: { port },
    expectedStatus: 200,
    label: 'Domain port',
  });
  const domain = parseDomain({ result, label: 'domain port' });

  if (scope.json) {
    writeJson(domain);
    return;
  }

  process.stdout.write(
    `${domain.hostname} now routes to port ${domain.targetPort ?? port}.\nA new connection check started. See the result with: rdc ${scope.product} domain list\n`,
  );
};

export const enableDomain = async ({ hostname, ...scope }: DomainScope & { hostname: string }) => {
  assertTarget(scope);
  assertHostname({ hostname });

  const result = await sendDomainRequest({
    scope,
    method: 'POST',
    suffix: `/${encodeURIComponent(hostname)}/enable`,
    body: undefined,
    expectedStatus: 200,
    label: 'Domain enable',
  });
  const domain = parseDomain({ result, label: 'domain enable' });

  if (scope.json) {
    writeJson(domain);
    return;
  }

  process.stdout.write(
    `Platform address turned on: ${domain.hostname}\nA new connection check started. See the result with: rdc ${scope.product} domain list\n`,
  );
};

export const disableDomain = async ({ hostname, yes, ...scope }: DomainScope & { hostname: string; yes: boolean }) => {
  assertTarget(scope);
  assertHostname({ hostname });

  if (!yes) {
    await confirmOrThrow({
      message: `Turn off ${hostname} for ${scope.resourceId}? The address stops serving it until you turn it on again.`,
      nonInteractiveError: 'Turning an address off needs confirmation. Pass --yes to turn it off without a prompt.',
      cancelledError: 'Nothing was turned off.',
      signal: scope.signal,
    });
  }

  const result = await sendDomainRequest({
    scope,
    method: 'POST',
    suffix: `/${encodeURIComponent(hostname)}/disable`,
    body: undefined,
    expectedStatus: 200,
    label: 'Domain disable',
  });
  const domain = parseDomain({ result, label: 'domain disable' });

  if (scope.json) {
    writeJson(domain);
    return;
  }

  process.stdout.write(
    `Platform address turned off: ${domain.hostname}\nTurn it on again with: rdc ${scope.product} domain enable\n`,
  );
};

export const setPrimaryDomain = async ({ hostname, ...scope }: DomainScope & { hostname: string }) => {
  assertTarget(scope);
  assertHostname({ hostname });

  const result = await sendDomainRequest({
    scope,
    method: 'POST',
    suffix: `/${encodeURIComponent(hostname)}/promote`,
    body: undefined,
    expectedStatus: 200,
    label: 'Primary domain',
  });
  const domain = parseDomain({ result, label: 'primary domain' });

  if (scope.json) {
    writeJson(domain);
    return;
  }

  process.stdout.write(`Primary custom domain: ${domain.hostname}\n`);
};
