import { z } from 'zod';
import { readErrorDetail, requestApi, writeDebug } from './api-request.js';
import { followDeploymentLogs } from './container-deployment-logs.js';
import { waitForOperation } from './container-operation-wait.js';
import { requestCredentials } from './request-credentials.js';
import { userAgent } from './user-agent.js';

export type ContainerAction = 'redeploy' | 'start' | 'stop' | 'restart';

const REQUEST_TIMEOUT_MS = 120000;
const IMAGE_TAG_PATTERN = /^\w[\w.-]{0,127}$/;

const actionLabels: Record<ContainerAction, string> = {
  redeploy: 'Redeploy',
  start: 'Start',
  stop: 'Stop',
  restart: 'Restart',
};

const acceptedSchema = z.object({
  accepted: z.literal(true),
  operationId: z.uuid(),
  deploymentId: z.string().min(1).optional(),
});

const knownErrors: Record<string, string> = {
  CONTAINER_NAME_AMBIGUOUS: 'Multiple containers have this name in the project. Use the resource UUID.',
  ARTIFACT_IMAGE_NOT_FOUND: 'The image tag was not found in the project registry. Push it before deploying.',
  CONTAINER_IMAGE_SETTING_UNSUPPORTED: 'Only applications deployed from an image support --image-tag.',
  CONTAINER_OPERATION_IN_PROGRESS: 'Another operation is in progress for this container. Wait for it to finish.',
};

const validateTarget = ({
  resourceId,
  project,
  imageTag,
}: {
  resourceId: string;
  project: string;
  imageTag: string | null;
}) => {
  const isDotSegment = resourceId === '.' || resourceId === '..';
  const isValidResource = resourceId.length <= 100 && /\S/.test(resourceId) && !isDotSegment;

  if (!isValidResource) {
    throw new Error(
      'Specify a Container Engine resource UUID or name (1–100 characters; dot segments are not supported).',
    );
  }

  if (!z.uuid().safeParse(project).success) {
    throw new Error('Specify --project <project-uuid>, not a project slug.');
  }

  if (imageTag !== null && !IMAGE_TAG_PATTERN.test(imageTag)) {
    throw new Error('Specify --image-tag as a registry tag: letters, digits, _, . or -, up to 128 characters.');
  }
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

const getFailureMessage = ({
  label,
  status,
  errorCode,
  requiredPermission,
  suggestedRoles,
}: {
  label: string;
  status: number;
  errorCode: string | null;
  requiredPermission: string | null;
  suggestedRoles: string[];
}) => {
  const knownError = errorCode === null ? undefined : knownErrors[errorCode];

  if (knownError) {
    return `${knownError} (${errorCode})`;
  }

  const detail = errorCode === null ? `HTTP ${status}` : `HTTP ${status}, ${errorCode}`;

  if (requiredPermission !== null) {
    return `${label} request failed (${detail}). ${getPermissionGuidance({ requiredPermission, suggestedRoles })}`;
  }

  return `${label} request failed (${detail}). Check login, project, permissions and active operations. For provider errors, check Console before retrying.`;
};

const validateOutputOptions = ({
  logs,
  json,
  waitTimeoutSeconds,
}: {
  logs: boolean;
  json: boolean;
  waitTimeoutSeconds: number | null;
}) => {
  if (logs && waitTimeoutSeconds === null) {
    throw new Error('--logs requires --wait.');
  }

  if (logs && json) {
    throw new Error('--logs cannot be combined with --json.');
  }
};

const getRequest = ({ action, imageTag }: { action: ContainerAction; imageTag: string | null }) => {
  if (imageTag === null) {
    return { path: action, body: undefined };
  }

  return { path: 'deploy-image', body: JSON.stringify({ imageTag }) };
};

/**
 * Sends one container operation request and prints its acceptance. With a wait timeout, polls the
 * accepted operation until it finishes. The request itself is never retried.
 */
export const runContainerAction = async ({
  action,
  resourceId,
  project,
  imageTag,
  apiUrl,
  json,
  logs,
  debug,
  waitTimeoutSeconds,
  signal,
}: {
  action: ContainerAction;
  resourceId: string;
  project: string;
  imageTag: string | null;
  apiUrl: string | undefined;
  json: boolean;
  logs: boolean;
  debug: boolean;
  waitTimeoutSeconds: number | null;
  signal: AbortSignal;
}) => {
  const label = actionLabels[action];

  validateTarget({ resourceId, project, imageTag });
  validateOutputOptions({ logs, json, waitTimeoutSeconds });

  const credentials = await requestCredentials(apiUrl);

  const request = getRequest({ action, imageTag });
  const path = `/v1/projects/${project}/compute/containers/${encodeURIComponent(resourceId)}/${request.path}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${credentials.token}`, 'User-Agent': userAgent };

  if (request.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await requestApi({
    url: `${credentials.endpoint}${path}`,
    init: {
      method: 'POST',
      headers,
      body: request.body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      redirect: 'error',
      cache: 'no-store',
    },
    debug,
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error(
      `${label} response unavailable. The request may have been accepted. Check Console before retrying.`,
    );
  });

  if (response.status !== 202) {
    const failure = await readErrorDetail(response);

    throw new Error(
      getFailureMessage({
        label,
        status: response.status,
        errorCode: failure.code,
        requiredPermission: failure.requiredPermission,
        suggestedRoles: failure.suggestedRoles,
      }),
    );
  }

  const parsed = acceptedSchema.safeParse(await response.json().catch(() => null));
  const isMissingDeployment = action === 'redeploy' && parsed.data?.deploymentId === undefined;

  if (!parsed.success || isMissingDeployment) {
    throw new Error(`Invalid ${action} response. Check Console before retrying.`);
  }

  const accepted = parsed.data;

  writeDebug({
    debug,
    message: `operation ${accepted.operationId} accepted, deployment ${accepted.deploymentId ?? 'none'}`,
  });

  if (!json) {
    const deployment = accepted.deploymentId ? `Deployment: ${accepted.deploymentId}\n` : '';
    process.stdout.write(`${label} accepted (not completed).\nOperation: ${accepted.operationId}\n${deployment}`);
  }

  if (waitTimeoutSeconds === null) {
    if (json) {
      process.stdout.write(`${JSON.stringify(accepted)}\n`);
    }

    return;
  }

  if (!json) {
    process.stderr.write('Waiting for the operation to finish...\n');
  }

  const waitRequest = {
    endpoint: credentials.endpoint,
    token: credentials.token,
    project,
    operationId: accepted.operationId,
    timeoutSeconds: waitTimeoutSeconds,
    signal,
    debug,
  };
  const status = await (logs ? followDeploymentLogs(waitRequest) : waitForOperation(waitRequest));

  const isSucceeded = status === 'SUCCEEDED';

  if (json) {
    const result = {
      accepted: accepted.accepted,
      operationId: accepted.operationId,
      deploymentId: accepted.deploymentId,
      status,
    };

    process.stdout.write(`${JSON.stringify(result)}\n`);
  }

  if (!isSucceeded) {
    throw new Error(`Operation ${accepted.operationId} ${status.toLowerCase()}. Check the deployment logs in Console.`);
  }

  if (!json) {
    process.stdout.write('Operation succeeded.\n');
  }
};
