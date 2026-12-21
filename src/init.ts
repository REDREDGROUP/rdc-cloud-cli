import { realpath } from 'node:fs/promises';
import { writeProjectSelection } from './project-file.js';
import { trustProjectFile } from './project-file-trust.js';
import { assertUserToken } from './request-credentials.js';
import { secretClient } from './secret-client.js';
import { type ActiveSecretConfiguration, readSecretConfiguration } from './secret-configuration.js';
import { chooseSecretSelection, readPreferredSelection } from './secret-configure.js';
import { formatSelectionTable } from './secret-status.js';

type FileSelection = Extract<ActiveSecretConfiguration, { source: 'file' }>;

const shouldKeepSelection = async ({
  selection,
  yes,
  signal,
}: {
  selection: FileSelection;
  yes: boolean;
  signal: AbortSignal;
}) => {
  console.error(`${formatSelectionTable({ ...selection, scope: selection.path })}\n`);

  if (yes) {
    return true;
  }

  const isInteractive = process.stdin.isTTY === true && process.stderr.isTTY === true;

  if (!isInteractive) {
    throw new Error('Without a terminal, pass --yes to use this selection.');
  }

  const { select } = await import('@inquirer/prompts');

  return select(
    {
      message: 'rdc.yaml already selects an environment',
      choices: [
        { name: 'Use this selection', value: true },
        { name: 'Choose another', value: false },
      ],
    },
    { signal, output: process.stderr },
  );
};

export const initProject = async ({
  apiUrl,
  debug,
  workspace,
  group,
  environment,
  yes,
  signal,
}: {
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  group?: string;
  environment?: string;
  yes: boolean;
  signal: AbortSignal;
}) => {
  const active = await readSecretConfiguration();
  const fileSelection = active?.source === 'file' ? active : null;
  const hasSelectionOption = workspace !== undefined || group !== undefined || environment !== undefined;

  if (fileSelection && !hasSelectionOption) {
    const isKept = await shouldKeepSelection({ selection: fileSelection, yes, signal });

    if (isKept) {
      await trustProjectFile({ selection: fileSelection, signal });

      console.error(`Secret commands in this directory use ${fileSelection.path}.`);
      return;
    }
  }

  const client = await secretClient({ apiUrl, debug: debug === true, signal });

  assertUserToken({
    isServiceAccount: client.isServiceAccount,
    hint: 'Run rdc init with a user login, commit rdc.yaml, then run rdc init --yes where the token is used.',
  });

  const current = await readPreferredSelection({ endpoint: client.endpoint });
  const chosen = await chooseSecretSelection({ client, workspace, group, environment, current, signal });
  const selection = {
    workspace: chosen.workspace.id,
    group: chosen.group.name,
    environment: chosen.environment.name,
  };
  const workingDirectory = await realpath(process.cwd());
  const directory = fileSelection?.directory ?? workingDirectory;
  const path = await writeProjectSelection({ directory, selection, workspaceName: chosen.workspace.name, signal });

  await trustProjectFile({ selection: { path, ...selection }, signal });

  console.error(`Saved the selection to ${path}. Commit it to share the selection with this repository.`);
  const workspaceLabel = `${chosen.workspace.name} (${chosen.workspace.id})`;
  const table = formatSelectionTable({ ...selection, workspace: workspaceLabel, scope: path });

  console.error(`\n${table}`);
};
