import { type AppClient, listApplications, listProjects, listWorkspaces } from './app-api.js';

export type InitChoice<T> = { name: string; value: T };

// Prompts are passed in so the selection can run without a terminal in tests.
export type InitPrompt = {
  select: <T>(input: { message: string; choices: InitChoice<T>[]; initial: T | undefined }) => Promise<T>;
  input: (input: { message: string; initial: string | undefined }) => Promise<string>;
};

export const createTerminalPrompt = ({ signal }: { signal: AbortSignal }): InitPrompt => ({
  select: async ({ message, choices, initial }) => {
    const { select } = await import('@inquirer/prompts');

    return select({ message, choices, default: initial }, { signal, output: process.stderr });
  },
  input: async ({ message, initial }) => {
    const { input } = await import('@inquirer/prompts');

    return input({ message, default: initial, required: true }, { signal, output: process.stderr });
  },
});

const NEW_APPLICATION = Symbol('new application');

export const chooseProject = async ({
  client,
  saved,
  prompt,
}: {
  client: AppClient;
  saved: string | undefined;
  prompt: InitPrompt;
}) => {
  const workspaces = await listWorkspaces({ client });

  if (workspaces === null) {
    const typed = await prompt.input({ message: 'Project UUID', initial: saved });

    return typed.trim();
  }

  if (workspaces.length === 0) {
    throw new Error('This account belongs to no workspace. Create or join one in Console first.');
  }

  const [onlyWorkspace] = workspaces;
  const workspace =
    workspaces.length === 1 && onlyWorkspace
      ? onlyWorkspace
      : await prompt.select({
          message: 'Workspace',
          choices: workspaces.map((item) => ({ name: item.name, value: item })),
          initial: undefined,
        });
  const projects = (await listProjects({ client, workspace: workspace.id })) ?? [];

  if (projects.length === 0) {
    throw new Error(`Workspace ${workspace.name} has no project you can read. Create one in Console first.`);
  }

  const project = await prompt.select({
    message: 'Project',
    choices: projects.map((item) => ({ name: `${item.name} (${item.slug})`, value: item })),
    initial: projects.find((item) => item.id === saved),
  });

  return project.id;
};

/** `exists` is false for a name typed for an application that is still to be created. */
export const chooseApplication = async ({
  client,
  project,
  saved,
  prompt,
}: {
  client: AppClient;
  project: string;
  saved: string | undefined;
  prompt: InitPrompt;
}) => {
  const names = await listApplications({ client, project });

  if (names.length > 0) {
    const choice = await prompt.select<string | typeof NEW_APPLICATION>({
      message: 'Application',
      choices: [
        ...names.map((name) => ({ name, value: name })),
        { name: 'A new application (created on the first deploy with --create)', value: NEW_APPLICATION },
      ],
      initial: saved !== undefined && names.includes(saved) ? saved : undefined,
    });

    if (choice !== NEW_APPLICATION) {
      return { name: choice, exists: true };
    }
  }

  const typed = await prompt.input({ message: 'Application name', initial: saved });
  const name = typed.trim();

  return { name, exists: names.includes(name) };
};
