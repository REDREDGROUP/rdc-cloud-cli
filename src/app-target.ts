import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { readProjectApp } from './project-file.js';
import { assertProjectUuid } from './project-option.js';

/** The nearest rdc.yaml with an app section, from the current directory upward. */
export const findProjectApp = async () => {
  let directory = await realpath(process.cwd());

  while (true) {
    const app = await readProjectApp(directory);

    if (app) {
      return { ...app, root: directory };
    }

    const parent = dirname(directory);

    if (parent === directory) {
      return null;
    }

    directory = parent;
  }
};

const assertAppName = ({ app }: { app: string }) => {
  const isDotSegment = app === '.' || app === '..';
  const isValid = app.length <= 100 && /\S/.test(app) && !isDotSegment;

  if (!isValid) {
    throw new Error('Specify the application UUID or name (1-100 characters).');
  }
};

/** Options win over rdc.yaml. A directory argument is taken from where the command runs. */
export const resolveDeployTarget = async ({
  project,
  app,
  directory,
}: {
  project: string | undefined;
  app: string | undefined;
  directory: string | undefined;
}) => {
  const file = await findProjectApp();
  const targetProject = project ?? file?.project;
  const targetApp = app ?? file?.name;

  if (targetProject === undefined || targetApp === undefined) {
    throw new Error('Specify --project <project-uuid> and --app <name>, or run rdc app init to save them in rdc.yaml.');
  }

  assertProjectUuid({ project: targetProject });
  assertAppName({ app: targetApp });

  const fileDirectory = file ? resolve(file.root, file.directory ?? '.') : undefined;
  const source = directory === undefined ? (fileDirectory ?? process.cwd()) : resolve(process.cwd(), directory);

  return { project: targetProject, app: targetApp, directory: source, file: file?.path ?? null };
};
