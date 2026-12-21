import { z } from 'zod';
import { assertUserToken } from './request-credentials.js';
import { secretClient } from './secret-client.js';
import { resolveSecretTarget } from './secret-target.js';

const MAX_PAGES = 100;

const pageSchema = z.object({
  items: z.array(
    z.object({
      name: z.string(),
      description: z.string().nullable(),
      visibility: z.string(),
      revision: z.number(),
      inheritedFrom: z.string().nullable(),
      updatedAt: z.string(),
    }),
  ),
  nextCursor: z.uuid().nullable(),
});
type SecretMetadata = z.infer<typeof pageSchema>['items'][number];

const formatSecretLine = (secret: SecretMetadata) => {
  if (secret.inheritedFrom) {
    return `${secret.name}  (inherited from ${secret.inheritedFrom})`;
  }

  return secret.name;
};

export const listSecrets = async ({
  apiUrl,
  debug,
  workspace,
  scope,
  group,
  environment,
  json,
  signal,
}: {
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  scope?: string;
  group?: string;
  environment?: string;
  json: boolean;
  signal: AbortSignal;
}) => {
  const client = await secretClient({ apiUrl, debug: debug === true, signal });

  assertUserToken({ isServiceAccount: client.isServiceAccount, hint: null });

  const target = await resolveSecretTarget({
    endpoint: client.endpoint,
    workspace,
    scope,
    group,
    environment,
    signal,
  });
  const secrets: SecretMetadata[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams(target.query);
    if (cursor) {
      query.set('cursor', cursor);
    }

    const result = await client.request({
      path: `/v1/workspaces/${target.workspaceId}/envault/secrets?${query}`,
      schema: pageSchema,
    });
    secrets.push(...result.items);
    cursor = result.nextCursor;
    if (!cursor) {
      break;
    }
  }

  signal.throwIfAborted();
  if (json) {
    process.stdout.write(`${JSON.stringify(secrets, null, 2)}\n`);
    return;
  }

  if (secrets.length === 0) {
    console.error(`No secrets in ${target.label}.`);
    return;
  }

  process.stdout.write(`${secrets.map(formatSecretLine).join('\n')}\n`);
};
