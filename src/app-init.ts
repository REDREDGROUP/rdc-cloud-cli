import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { findProjectApp } from './app-target.js';
import { PROJECT_FILE_NAME, writeProjectApp } from './project-file.js';
import { assertProjectUuid } from './project-option.js';

const NAME_PATTERN = /^\S(?:.{0,98}\S)?$/;

const ask = async ({
  message,
  initial,
  signal,
}: {
  message: string;
  initial: string | undefined;
  signal: AbortSignal;
}) => {
  const isInteractive = process.stdin.isTTY === true && process.stderr.isTTY === true;

  if (!isInteractive) {
    throw new Error('Without a terminal, pass --project, --name and optionally --directory.');
  }

  const { input } = await import('@inquirer/prompts');

  return input({ message, default: initial, required: true }, { signal, output: process.stderr });
};

/** Saves which application this repository deploys to, and from which directory, in rdc.yaml. */
export const initApplication = async ({
  project,
  name,
  directory,
  signal,
}: {
  project: string | undefined;
  name: string | undefined;
  directory: string | undefined;
  signal: AbortSignal;
}) => {
  const existing = await findProjectApp();
  const root = existing?.root ?? (await realpath(process.cwd()));
  const chosenProject = project ?? (await ask({ message: 'Project UUID', initial: existing?.project, signal })).trim();
  const chosenName = name ?? (await ask({ message: 'Application name', initial: existing?.name, signal })).trim();

  assertProjectUuid({ project: chosenProject });

  if (!NAME_PATTERN.test(chosenName)) {
    throw new Error('Specify an application name of 1-100 characters.');
  }

  // With no option the directory already saved stays; otherwise the current directory is the one to deploy.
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

  console.error(`Saved the application to ${path}. Commit it so rdc app deploy works anywhere in this repository.`);
  console.error(`\n  project    ${chosenProject}\n  name       ${chosenName}\n  directory  ${savedDirectory ?? '.'}`);
  console.error(`\n${PROJECT_FILE_NAME} holds no secret values.`);
};
