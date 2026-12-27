import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { type ProjectApp, readProjectApps } from './project-file.js';
import { assertProjectUuid } from './project-option.js';

/** The nearest rdc.yaml that lists applications, from the current directory upward. */
export const findProjectApps = async () => {
  let directory = await realpath(process.cwd());

  while (true) {
    const file = await readProjectApps(directory);

    if (file) {
      return { ...file, root: directory };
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

const MISSING_TARGET =
  'Specify --project <project-uuid> and --app <name>, or run rdc ca init to save them in rdc.yaml.';

type ProjectApps = NonNullable<Awaited<ReturnType<typeof findProjectApps>>>;

const toFileTarget = ({ file, app }: { file: ProjectApps; app: ProjectApp }) => ({
  project: app.project,
  app: app.name,
  directory: resolve(file.root, app.directory ?? '.'),
});

// An application rdc.yaml does not list still takes its project from the file when every listed one shares it.
const findSharedProject = ({ file }: { file: ProjectApps | null }) => {
  const projects = new Set(file?.apps.map((app) => app.project));
  const [project] = projects;

  return projects.size === 1 ? project : undefined;
};

const chooseListedApp = async ({
  file,
  choose,
}: {
  file: ProjectApps;
  choose: ((names: string[]) => Promise<string>) | null;
}) => {
  const [only] = file.apps;

  if (file.apps.length === 1 && only) {
    return only;
  }

  const names = file.apps.map((app) => app.name);

  if (choose === null) {
    throw new Error(`${file.path} lists several applications (${names.join(', ')}). Pass --app <name> or --all.`);
  }

  const chosen = await choose(names);
  const app = file.apps.find((item) => item.name === chosen);

  if (!app) {
    throw new Error(`${chosen} is not listed in ${file.path}.`);
  }

  return app;
};

/**
 * Options win over rdc.yaml. --app picks a listed application by name, or names one the file does not list.
 * A directory argument is taken from where the command runs.
 */
export const resolveDeployTargets = async ({
  project,
  app,
  directory,
  all,
  choose,
}: {
  project: string | undefined;
  app: string | undefined;
  directory: string | undefined;
  all: boolean;
  // Asks which listed application to deploy; null when there is no terminal to ask in.
  choose: ((names: string[]) => Promise<string>) | null;
}) => {
  const file = await findProjectApps();

  if (all) {
    const hasSingleTargetOption = project !== undefined || app !== undefined || directory !== undefined;

    if (hasSingleTargetOption) {
      throw new Error('--all deploys every application in rdc.yaml. Leave out --project, --app and the directory.');
    }

    if (file === null) {
      throw new Error('--all needs an rdc.yaml that lists applications. Run rdc ca init for each one first.');
    }

    return file.apps.map((item) => toFileTarget({ file, app: item }));
  }

  const hasNoTarget = app === undefined && file === null;

  if (hasNoTarget) {
    throw new Error(MISSING_TARGET);
  }

  const listed =
    app === undefined && file !== null
      ? await chooseListedApp({ file, choose })
      : file?.apps.find((item) => item.name === app);
  const fileTarget = file !== null && listed ? toFileTarget({ file, app: listed }) : undefined;
  const targetProject = project ?? fileTarget?.project ?? findSharedProject({ file });
  const targetApp = app ?? fileTarget?.app;

  if (targetProject === undefined || targetApp === undefined) {
    throw new Error(MISSING_TARGET);
  }

  assertProjectUuid({ project: targetProject });
  assertAppName({ app: targetApp });

  const source = directory === undefined ? (fileTarget?.directory ?? process.cwd()) : resolve(process.cwd(), directory);

  return [{ project: targetProject, app: targetApp, directory: source }];
};
