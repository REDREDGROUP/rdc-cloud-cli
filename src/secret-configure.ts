import { realpath } from 'node:fs/promises';
import { z } from 'zod';
import { isInteractiveTerminal } from './interactive-terminal.js';
import { PROJECT_FILE_NAME, readProjectSelection } from './project-file.js';
import { assertUserToken } from './request-credentials.js';
import { secretClient } from './secret-client.js';
import {
  type ActiveSecretConfiguration,
  readSecretConfiguration,
  saveSecretConfiguration,
} from './secret-configuration.js';
import { formatSelectionTable } from './secret-status.js';

const pageSchema = z.object({
  items: z.array(z.object({ id: z.uuid(), name: z.string() })),
  nextCursor: z.uuid().nullable(),
});

export const readPreferredSelection = async ({ endpoint }: { endpoint: string }) => {
  // An unreadable saved selection must not block choosing a new one.
  const active = await readSecretConfiguration().catch(() => null);
  const isSameApi = active?.source === 'file' || active?.apiUrl === endpoint;

  return isSameApi ? active : null;
};

export const chooseSecretSelection = async ({
  client,
  workspace,
  group,
  environment,
  current,
  signal,
}: {
  client: Awaited<ReturnType<typeof secretClient>>;
  workspace?: string;
  group?: string;
  environment?: string;
  current: ActiveSecretConfiguration | null;
  signal: AbortSignal;
}) => {
  const selectOption = async ({
    message,
    parameters,
    selected,
    preferred,
    byId = false,
  }: {
    message: string;
    parameters: Record<string, string>;
    selected?: string;
    preferred?: string;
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
    const findOption = (value: string) => options.find((option) => (byId ? option.id : option.name) === value);
    if (selected) {
      const match = findOption(selected);
      if (!match) {
        throw new Error('Selected workspace, group or environment is unavailable.');
      }
      return match;
    }
    if (!options.length) {
      throw new Error('No accessible options. Create a Secret Group and environment in Console first.');
    }
    if (!isInteractiveTerminal()) {
      throw new Error('Without a terminal, pass --workspace, --group and --environment.');
    }
    const { select } = await import('@inquirer/prompts');
    return select(
      {
        message,
        choices: options.map((option) => ({ name: option.name, value: option })),
        default: preferred ? findOption(preferred) : undefined,
      },
      { signal, output: process.stderr },
    );
  };
  const selectedWorkspace = await selectOption({
    message: 'Workspace',
    parameters: {},
    selected: workspace,
    preferred: current?.workspace,
    byId: true,
  });
  const isCurrentWorkspace = selectedWorkspace.id === current?.workspace;
  const selectedGroup = await selectOption({
    message: 'Secret Group (project)',
    parameters: { workspaceId: selectedWorkspace.id },
    selected: group,
    preferred: isCurrentWorkspace ? current?.group : undefined,
  });
  const isCurrentGroup = isCurrentWorkspace && selectedGroup.name === current?.group;
  const selectedEnvironment = await selectOption({
    message: 'Environment',
    parameters: { workspaceId: selectedWorkspace.id, collectionId: selectedGroup.id },
    selected: environment,
    preferred: isCurrentGroup ? current?.environment : undefined,
  });

  return { workspace: selectedWorkspace, group: selectedGroup, environment: selectedEnvironment };
};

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

  assertUserToken({
    isServiceAccount: client.isServiceAccount,
    hint: 'Pass --workspace, --group and --environment to rdc secret download or run instead.',
  });

  const directory = await realpath(process.cwd());
  const hasProjectSelection = (await readProjectSelection(directory)) !== null;

  if (hasProjectSelection) {
    throw new Error(`${PROJECT_FILE_NAME} in this directory sets the selection. Run rdc init to change it.`);
  }

  const current = await readPreferredSelection({ endpoint: client.endpoint });
  const chosen = await chooseSecretSelection({ client, workspace, group, environment, current, signal });
  const selection = {
    workspace: chosen.workspace.id,
    group: chosen.group.name,
    environment: chosen.environment.name,
  };

  await saveSecretConfiguration({ selection: { apiUrl: client.endpoint, ...selection }, signal });

  console.error('Saved Envault selection in your RDC configuration directory for this folder and its subfolders.');
  const workspaceLabel = `${chosen.workspace.name} (${chosen.workspace.id})`;
  const table = formatSelectionTable({ ...selection, workspace: workspaceLabel, scope: directory });

  console.error(`\n${table}`);
};
