import { z } from 'zod';
import { SERVICE_ACCOUNT_TOKEN_UNSUPPORTED } from './request-credentials.js';
import { secretClient } from './secret-client.js';
import { saveSecretConfiguration } from './secret-configuration.js';

const pageSchema = z.object({
  items: z.array(z.object({ id: z.uuid(), name: z.string() })),
  nextCursor: z.uuid().nullable(),
});
export const configureSecrets = async ({
  apiUrl,
  debug,
  workspace,
  group,
  environment,
  signal,
}: {
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  group?: string;
  environment?: string;
  signal: AbortSignal;
}) => {
  const client = await secretClient({ apiUrl, debug: debug === true, signal });
  if (client.isServiceAccount) {
    throw new Error(
      `${SERVICE_ACCOUNT_TOKEN_UNSUPPORTED} Pass --workspace, --group and --environment to rdc secret download or runtime instead.`,
    );
  }
  const selectOption = async ({
    message,
    parameters,
    selected,
    byId = false,
  }: {
    message: string;
    parameters: Record<string, string>;
    selected?: string;
    byId?: boolean;
  }) => {
    const options: { id: string; name: string }[] = [];
    const cursors = new Set<string>();
    const loadPage = async (after?: string): Promise<void> => {
      const query = new URLSearchParams(parameters);
      if (after) {
        query.set('after', after);
      }
      const page = await client.request({ path: `/v1/envault/configuration?${query}`, schema: pageSchema });
      options.push(...page.items);
      if (page.nextCursor) {
        if (cursors.has(page.nextCursor)) {
          throw new Error('Invalid configuration pagination.');
        }
        cursors.add(page.nextCursor);
        await loadPage(page.nextCursor);
      }
    };
    await loadPage();
    if (selected) {
      const match = options.find((option) => (byId ? option.id : option.name) === selected);
      if (!match) {
        throw new Error('Selected workspace, group or environment is unavailable.');
      }
      return match;
    }
    if (!options.length) {
      throw new Error('No accessible options. Create a Secret Group and environment in Console first.');
    }
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw new Error('Non-interactive configure requires --workspace, --group and --environment.');
    }
    const { select } = await import('@inquirer/prompts');
    return select(
      { message, choices: options.map((option) => ({ name: option.name, value: option })) },
      { signal, output: process.stderr },
    );
  };
  const selectedWorkspace = await selectOption({
    message: 'Workspace',
    parameters: {},
    selected: workspace,
    byId: true,
  });
  const selectedGroup = await selectOption({
    message: 'Secret Group (project)',
    parameters: { workspaceId: selectedWorkspace.id },
    selected: group,
  });
  const selectedEnvironment = await selectOption({
    message: 'Environment',
    parameters: { workspaceId: selectedWorkspace.id, collectionId: selectedGroup.id },
    selected: environment,
  });
  const config = {
    apiUrl: client.endpoint,
    workspace: selectedWorkspace.id,
    group: selectedGroup.name,
    environment: selectedEnvironment.name,
  };
  await saveSecretConfiguration({ selection: config, signal });
  console.error('Saved Envault selection in your RDC configuration directory for this folder and its subfolders.');
};
