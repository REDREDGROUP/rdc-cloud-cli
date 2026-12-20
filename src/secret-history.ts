import { z } from 'zod';
import { SERVICE_ACCOUNT_TOKEN_UNSUPPORTED } from './request-credentials.js';
import { secretClient } from './secret-client.js';
import { resolveSecretTarget } from './secret-target.js';

const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

type TargetOptions = {
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  scope?: string;
  group?: string;
  environment?: string;
};

const changeSchema = z.object({
  id: z.uuid(),
  kind: z.string(),
  source: z.string(),
  actor: z.object({ id: z.uuid(), name: z.string().nullable(), email: z.string().nullable() }).nullable(),
  revertedChangeId: z.uuid().nullable(),
  secrets: z.array(
    z.object({ name: z.string(), previousName: z.string().nullable(), action: z.string(), revision: z.number() }),
  ),
  createdAt: z.string(),
});
const changesSchema = z.object({ items: z.array(changeSchema), nextCursor: z.uuid().nullable() });
const deletedSchema = z.object({ deleted: z.array(z.string()), changeId: z.uuid() });
const restoredSchema = z.object({ restored: z.array(z.string()), changeId: z.uuid() });
const rollbackSchema = z.object({ changeId: z.uuid() });

const openTarget = async ({ signal, ...options }: TargetOptions & { signal: AbortSignal }) => {
  const client = await secretClient({ apiUrl: options.apiUrl, debug: options.debug === true, signal });
  if (client.isServiceAccount) {
    throw new Error(SERVICE_ACCOUNT_TOKEN_UNSUPPORTED);
  }

  const target = await resolveSecretTarget({ endpoint: client.endpoint, ...options });

  return { client, target };
};

const validateNames = (names: string[]) => {
  if (names.length === 0) {
    throw new Error('Specify at least one key name.');
  }

  if (names.length > 100) {
    throw new Error('At most 100 keys can be changed at once.');
  }

  const hasDuplicate = new Set(names).size !== names.length;
  if (hasDuplicate) {
    throw new Error('Each key name can be given only once.');
  }

  for (const name of names) {
    const isValidName = SECRET_NAME_PATTERN.test(name) && name.length <= 100;
    if (!isValidName) {
      throw new Error(`Invalid key ${JSON.stringify(name)}. Use uppercase letters, digits and underscores.`);
    }
  }
};

const confirmAction = async ({ message, yes, signal }: { message: string; yes: boolean; signal: AbortSignal }) => {
  if (yes) {
    return;
  }

  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error('Confirmation required. Pass --yes to run without a prompt.');
  }

  const { confirm } = await import('@inquirer/prompts');
  const isConfirmed = await confirm({ message, default: false }, { signal, output: process.stderr });
  if (!isConfirmed) {
    throw new Error('Cancelled. Nothing was changed.');
  }
};

const formatActor = (actor: z.infer<typeof changeSchema>['actor']) => {
  if (!actor) {
    return 'system';
  }

  return actor.email ?? actor.name ?? actor.id;
};

const formatKey = (secret: z.infer<typeof changeSchema>['secrets'][number]) => {
  const isRenamed = secret.previousName !== null;
  const name = isRenamed ? `${secret.previousName} -> ${secret.name}` : secret.name;

  return `${name} (${secret.action.toLowerCase()})`;
};

const formatChange = (change: z.infer<typeof changeSchema>) => {
  const keys = change.secrets.map(formatKey).join(', ');

  return `${change.createdAt}  ${change.id}  ${change.kind.toLowerCase()} via ${change.source.toLowerCase()} by ${formatActor(change.actor)}\n  ${keys}`;
};

export const listSecretHistory = async ({
  limit,
  json,
  signal,
  ...options
}: TargetOptions & { limit: number; json: boolean; signal: AbortSignal }) => {
  const { client, target } = await openTarget({ ...options, signal });
  const query = new URLSearchParams(target.query);
  query.set('limit', String(limit));

  const result = await client.request({
    path: `/v1/workspaces/${target.workspaceId}/envault/secrets/changes?${query}`,
    schema: changesSchema,
  });
  signal.throwIfAborted();

  if (json) {
    process.stdout.write(`${JSON.stringify(result.items, null, 2)}\n`);
    return;
  }

  if (result.items.length === 0) {
    console.error(`No recorded changes in ${target.label}.`);
    return;
  }

  process.stdout.write(`${result.items.map(formatChange).join('\n')}\n`);
};

export const deleteSecrets = async ({
  names,
  yes,
  json,
  signal,
  ...options
}: TargetOptions & { names: string[]; yes: boolean; json: boolean; signal: AbortSignal }) => {
  validateNames(names);
  const { client, target } = await openTarget({ ...options, signal });
  await confirmAction({ message: `Delete ${names.join(', ')} from ${target.label}?`, yes, signal });

  const result = await client.request({
    path: `/v1/workspaces/${target.workspaceId}/envault/secrets/delete?${target.query}`,
    method: 'POST',
    schema: deletedSchema,
    body: { names },
  });
  signal.throwIfAborted();

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`${result.deleted.map((name) => `Deleted ${name}`).join('\n')}\n`);
  console.error('Restore within 90 days with rdc secret restore.');
};

export const restoreSecrets = async ({
  names,
  json,
  signal,
  ...options
}: TargetOptions & { names: string[]; json: boolean; signal: AbortSignal }) => {
  validateNames(names);
  const { client, target } = await openTarget({ ...options, signal });

  const result = await client.request({
    path: `/v1/workspaces/${target.workspaceId}/envault/secrets/restore?${target.query}`,
    method: 'POST',
    schema: restoredSchema,
    body: { names },
  });
  signal.throwIfAborted();

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`${result.restored.map((name) => `Restored ${name}`).join('\n')}\n`);
};

export const rollbackChange = async ({
  changeId,
  yes,
  json,
  signal,
  ...options
}: TargetOptions & { changeId: string; yes: boolean; json: boolean; signal: AbortSignal }) => {
  if (!z.uuid().safeParse(changeId).success) {
    throw new Error('Specify a change ID from rdc secret history.');
  }

  const { client, target } = await openTarget({ ...options, signal });
  await confirmAction({ message: `Revert change ${changeId} in ${target.label}?`, yes, signal });

  const result = await client.request({
    path: `/v1/workspaces/${target.workspaceId}/envault/secrets/changes/${changeId}/rollback?${target.query}`,
    method: 'POST',
    schema: rollbackSchema,
  });
  signal.throwIfAborted();

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  process.stdout.write(`Reverted as change ${result.changeId}\n`);
};
