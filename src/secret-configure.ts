import { realpath } from 'node:fs/promises';
import { z } from 'zod';
import { PROJECT_FILE_NAME, readProjectSelection, writeProjectSelection } from './project-file.js';
import { trustProjectFile } from './project-file-trust.js';
import { assertUserToken } from './request-credentials.js';
import { secretClient } from './secret-client.js';
import { readSecretConfiguration, saveSecretConfiguration } from './secret-configuration.js';
import { formatSelectionTable } from './secret-status.js';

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
  file,
  signal,
}: {
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  group?: string;
  environment?: string;
  file: boolean;
  signal: AbortSignal;
}) => {
  const client = await secretClient({ apiUrl, debug: debug === true, signal });

  assertUserToken({
    isServiceAccount: client.isServiceAccount,
    hint: 'Pass --workspace, --group and --environment to rdc secret download or run instead.',
  });

  const directory = await realpath(process.cwd());
  const hasProjectSelection = !file && (await readProjectSelection(directory)) !== null;

  if (hasProjectSelection) {
    throw new Error(
      `${PROJECT_FILE_NAME} in this directory sets the selection. Run rdc secret configure --file to change it.`,
    );
  }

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
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw new Error('Non-interactive configure requires --workspace, --group and --environment.');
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
  // An unreadable saved selection must not block choosing a new one.
  const active = await readSecretConfiguration().catch(() => null);
  const isSameApi = active?.source === 'file' || active?.apiUrl === client.endpoint;
  const current = isSameApi ? active : null;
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
  const selection = {
    workspace: selectedWorkspace.id,
    group: selectedGroup.name,
    environment: selectedEnvironment.name,
  };
  const workspaceLabel = `${selectedWorkspace.name} (${selectedWorkspace.id})`;

  if (file) {
    const path = await writeProjectSelection({ directory, selection, signal });

    await trustProjectFile({ selection: { path, ...selection }, signal });

    console.error(`Saved Envault selection to ${path}. Commit it to share the selection with this repository.`);
    console.error(`\n${formatSelectionTable({ ...selection, workspace: workspaceLabel, scope: path })}`);
    return;
  }

  await saveSecretConfiguration({ selection: { apiUrl: client.endpoint, ...selection }, signal });

  console.error('Saved Envault selection in your RDC configuration directory for this folder and its subfolders.');
  console.error(`\n${formatSelectionTable({ ...selection, workspace: workspaceLabel, scope: directory })}`);
};
