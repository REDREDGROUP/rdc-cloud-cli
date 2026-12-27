import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { AppClient } from './app-api.js';
import { chooseApplication, chooseProject, type InitPrompt } from './app-init-target.js';
import { findProjectApps } from './app-target.js';
import { PROJECT_FILE_NAME, writeProjectApp } from './project-file.js';
import { assertProjectUuid } from './project-option.js';

const NAME_PATTERN = /^\S(?:.{0,98}\S)?$/;

const createClient = async ({
  apiUrl,
  debug,
  signal,
}: {
  apiUrl: string | undefined;
  debug: boolean;
  signal: AbortSignal;
}): Promise<AppClient> => {
  const { requestCredentials } = await import('./request-credentials.js');
  const credentials = await requestCredentials(apiUrl);

  return { endpoint: credentials.endpoint, token: credentials.token, debug, signal };
};

const requireTerminal = () => {
  const isInteractive = process.stdin.isTTY === true && process.stderr.isTTY === true;

  if (!isInteractive) {
    throw new Error('Without a terminal, pass --project, --name and optionally --directory.');
  }
};

const createTerminalPrompt = ({ signal }: { signal: AbortSignal }): InitPrompt => ({
  select: async ({ message, choices, initial }) => {
    const { select } = await import('@inquirer/prompts');

    return select({ message, choices, default: initial }, { signal, output: process.stderr });
  },
  input: async ({ message, initial }) => {
    const { input } = await import('@inquirer/prompts');

    return input({ message, default: initial, required: true }, { signal, output: process.stderr });
  },
});

// Options answer without the network; anything missing is chosen from the account's own lists.
const resolveTarget = async ({
  project,
  name,
  saved,
  apiUrl,
  debug,
  prompt,
  signal,
}: {
  project: string | undefined;
  name: string | undefined;
  saved: { project: string | undefined; name: string | undefined };
  apiUrl: string | undefined;
  debug: boolean;
  prompt: InitPrompt | null;
  signal: AbortSignal;
}) => {
  if (project !== undefined && name !== undefined) {
    return { project, name, isNew: false };
  }

  if (prompt === null) {
    requireTerminal();
  }

  const answers = prompt ?? createTerminalPrompt({ signal });
  const client = await createClient({ apiUrl, debug, signal });
  const chosenProject = project ?? (await chooseProject({ client, saved: saved.project, prompt: answers }));

  assertProjectUuid({ project: chosenProject });

  if (name !== undefined) {
    return { project: chosenProject, name, isNew: false };
  }

  const application = await chooseApplication({
    client,
    project: chosenProject,
    saved: saved.name,
    prompt: answers,
  });

  return { project: chosenProject, name: application.name, isNew: !application.exists };
};

/** Saves an application this repository deploys to, and from which directory, in rdc.yaml. */
export const initApplication = async ({
  project,
  name,
  directory,
  apiUrl,
  debug,
  prompt,
  signal,
}: {
  project: string | undefined;
  name: string | undefined;
  directory: string | undefined;
  apiUrl: string | undefined;
  debug: boolean;
  // Null uses the terminal; tests pass their own answers.
  prompt: InitPrompt | null;
  signal: AbortSignal;
}) => {
  const file = await findProjectApps();
  const root = file?.root ?? (await realpath(process.cwd()));
  const [firstApp] = file?.apps ?? [];
  const named = file?.apps.find((app) => app.name === name);
  const saved = { project: named?.project ?? firstApp?.project, name: named?.name ?? firstApp?.name };
  const target = await resolveTarget({ project, name, saved, apiUrl, debug, prompt, signal });
  const chosenProject = target.project;
  const chosenName = target.name;

  assertProjectUuid({ project: chosenProject });

  if (!NAME_PATTERN.test(chosenName)) {
    throw new Error('Specify an application name of 1-100 characters.');
  }

  // With no option the directory already saved for this application stays; otherwise the current directory is used.
  const existing = file?.apps.find((app) => app.name === chosenName);
  const workingDirectory = await realpath(process.cwd());
  const requested =
    directory === undefined
      ? resolve(root, existing?.directory ?? relative(root, workingDirectory))
      : resolve(workingDirectory, directory);
  const source = await realpath(requested).catch(() => null);
  const sourceEntry = source === null ? null : await stat(source);

  if (source === null || !sourceEntry?.isDirectory()) {
    throw new Error(`${requested} is not a directory.`);
  }

  const relativeSource = relative(root, source);
  const isOutside = relativeSource.startsWith('..') || isAbsolute(relativeSource);

  if (isOutside) {
    throw new Error(`The directory to deploy must be inside ${root}.`);
  }

  const savedDirectory = relativeSource === '' ? undefined : relativeSource.split(sep).join('/');
  const path = await writeProjectApp({
    directory: root,
    app: { project: chosenProject, name: chosenName, directory: savedDirectory },
    signal,
  });

  console.error(`Saved the application to ${path}. Commit it so rdc ca deploy works anywhere in this repository.`);
  console.error(`\n  project    ${chosenProject}\n  name       ${chosenName}\n  directory  ${savedDirectory ?? '.'}`);
  console.error(`\n${PROJECT_FILE_NAME} holds no secret values.`);

  if (target.isNew) {
    console.error(
      `\n${chosenName} does not exist yet. Create it with: rdc ca deploy --app ${chosenName} --create --region <region> --cpu <cores> --memory <mb>`,
    );
  }
};
