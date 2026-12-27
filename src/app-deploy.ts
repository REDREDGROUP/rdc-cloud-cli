import { setTimeout as sleep } from 'node:timers/promises';
import {
  type AppClient,
  type ApplicationBuild,
  type AppTarget,
  createApplication,
  createBuild,
  findApplication,
  readBuild,
  readBuildLogs,
  startBuild,
} from './app-api.js';
import { createSourceArchive } from './app-archive.js';
import { resolveDeployTargets } from './app-target.js';
import { uploadArchive } from './app-upload.js';
import { waitForOperation } from './operation-wait.js';
import { requestCredentials } from './request-credentials.js';
import { createStatusLine, formatBytes, formatProgressBar, type StatusLine } from './terminal-progress.js';

const DOCUMENTATION_URL = 'https://docs.redredgroup.com';
const POLL_INTERVAL_MS = 2000;
const MIN_DEPLOYMENT_WAIT_SECONDS = 30;
const FINISHED_STATUSES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT']);
// Only printable text and newlines from the build reach the terminal.
const UNSAFE_LOG_CHARACTERS = /[^\P{Cc}\n\t]/gu;

const buildErrors: Record<string, string> = {
  BUILD_FAILED: 'The build failed. See the build output above.',
  BUILD_SOURCE_INVALID: 'The source could not be used. Check that the directory holds the application.',
  BUILD_TIMED_OUT: 'The build took longer than allowed and was stopped.',
  BUILD_CANCELLED: 'The build was cancelled.',
  BUILD_DEPLOYMENT_FAILED: 'The image was built, but its deployment could not be started.',
  BUILD_INFRASTRUCTURE_FAILED: 'The build could not be completed. Try again shortly.',
  BUILD_INTERRUPTED: 'The build was interrupted. Deploy again.',
};

type NewApplication = { region: string; cpuCores: number; memoryMb: number };

const ensureApplication = async ({
  client,
  target,
  create,
  status,
}: {
  client: AppClient;
  target: AppTarget;
  create: NewApplication | null;
  status: StatusLine;
}) => {
  const existing = await findApplication({ client, target });

  if (existing) {
    return existing;
  }

  if (create === null) {
    throw new Error(
      `No application "${target.app}" in this project. Create it in Console, or pass --create with --region, --cpu and --memory.`,
    );
  }

  status.start(`Creating application ${target.app}`);

  const created = await createApplication({
    client,
    project: target.project,
    application: { name: target.app, ...create },
  });

  status.succeed(`Created application ${created.name}`);

  return created;
};

const followBuild = async ({
  client,
  target,
  buildId,
  timeoutSeconds,
  deadline,
  status,
}: {
  client: AppClient;
  target: AppTarget;
  buildId: string;
  timeoutSeconds: number;
  deadline: number;
  status: StatusLine;
}): Promise<ApplicationBuild> => {
  let offset = 0;

  while (true) {
    const build = await readBuild({ client, target, buildId });
    const logs = await readBuildLogs({ client, target, buildId, offset });

    if (logs.text !== '') {
      status.stop();
      process.stderr.write(logs.text.replace(UNSAFE_LOG_CHARACTERS, ''));
    }

    offset = logs.nextOffset;

    const isFinished = FINISHED_STATUSES.has(build.status) && logs.isComplete;

    if (isFinished) {
      status.stop();

      return build;
    }

    if (Date.now() > deadline) {
      status.stop();

      throw new Error(
        `Still building after ${timeoutSeconds} seconds. The build continues; check it in Console (build ${buildId}).`,
      );
    }

    status.start(build.status === 'DEPLOYING' ? 'Starting deployment' : 'Building');
    await sleep(POLL_INTERVAL_MS, undefined, { signal: client.signal });
  }
};

const SHOWN_ENVIRONMENT_FILES = 5;

// Environment files stay on this machine; the application gets its variables from its own settings.
const writeEnvironmentFileNotice = ({ files }: { files: string[] }) => {
  if (files.length === 0) {
    return;
  }

  const shown = files.slice(0, SHOWN_ENVIRONMENT_FILES).map((file) => file.replace(UNSAFE_LOG_CHARACTERS, ''));
  const hidden = files.length - shown.length;
  const more = hidden > 0 ? ` and ${hidden} more` : '';

  process.stderr.write(
    `  Not uploaded: ${shown.join(', ')}${more}\n  Environment files stay on this machine. Set the variables the application needs in its settings.\n  ${DOCUMENTATION_URL}\n`,
  );
};

const withBuildAddress = ({ message, build }: { message: string; build: ApplicationBuild }) => {
  if (build.consoleUrl === undefined) {
    return message;
  }

  return `${message}\n  Build: ${build.consoleUrl}`;
};

// A build that succeeded has only started the deployment; this follows it until the new version is running.
const followDeployment = async ({
  client,
  target,
  build,
  deadline,
  status,
}: {
  client: AppClient;
  target: AppTarget;
  build: ApplicationBuild;
  deadline: number;
  status: StatusLine;
}) => {
  const operationId = build.deploymentOperationId;

  if (!operationId) {
    return;
  }

  const remainingSeconds = Math.ceil((deadline - Date.now()) / 1000);

  status.start('Deploying');

  const result = await waitForOperation({
    endpoint: client.endpoint,
    token: client.token,
    project: target.project,
    operationId,
    timeoutSeconds: Math.max(remainingSeconds, MIN_DEPLOYMENT_WAIT_SECONDS),
    signal: client.signal,
    debug: client.debug,
  });

  status.stop();

  if (result !== 'SUCCEEDED') {
    throw new Error(
      withBuildAddress({
        message: `The image was built, but the deployment did not succeed. Check the application in Console. (${result}, operation ${operationId})`,
        build,
      }),
    );
  }
};

const chooseInTerminal = ({ signal }: { signal: AbortSignal }) => {
  const isInteractive = process.stdin.isTTY === true && process.stderr.isTTY === true;

  if (!isInteractive) {
    return null;
  }

  return async (names: string[]) => {
    const { select } = await import('@inquirer/prompts');

    return select(
      { message: 'Application to deploy', choices: names.map((name) => ({ name, value: name })) },
      { signal, output: process.stderr },
    );
  };
};

const deployTarget = async ({
  client,
  resolved,
  create,
  json,
  waitTimeoutSeconds,
  signal,
}: {
  client: AppClient;
  resolved: AppTarget & { directory: string };
  create: NewApplication | null;
  json: boolean;
  waitTimeoutSeconds: number | null;
  signal: AbortSignal;
}) => {
  const target: AppTarget = { project: resolved.project, app: resolved.app };
  const status = createStatusLine();

  process.stderr.write(`Deploying ${resolved.directory}\n  to ${target.app} in project ${target.project}\n`);

  try {
    const application = await ensureApplication({ client, target, create, status });

    status.start('Packing source');

    const archive = await createSourceArchive({ directory: resolved.directory, signal });

    try {
      const ignoreNote = archive.usesGitIgnore ? '' : ', without .git and node_modules';

      status.succeed(`Packed ${archive.fileCount} files (${formatBytes(archive.sizeBytes)}${ignoreNote})`);
      writeEnvironmentFileNotice({ files: archive.environmentFiles });

      const created = await createBuild({ client, target, sizeBytes: archive.sizeBytes, sha256: archive.sha256 });

      status.start(`Uploading ${formatProgressBar({ loaded: 0, total: archive.sizeBytes })}`);
      await uploadArchive({
        url: created.upload.url,
        headers: created.upload.headers,
        path: archive.path,
        sizeBytes: archive.sizeBytes,
        onProgress: (loaded) => {
          status.update(`Uploading ${formatProgressBar({ loaded, total: archive.sizeBytes })}`);
        },
        signal,
      });
      status.succeed(`Uploaded ${formatBytes(archive.sizeBytes)}`);

      const started = await startBuild({ client, target, buildId: created.build.id });

      if (waitTimeoutSeconds === null) {
        process.stderr.write(
          `${withBuildAddress({ message: `Build ${started.id} started. It deploys the application when it succeeds.`, build: started })}\n`,
        );

        if (json) {
          const result = {
            app: target.app,
            buildId: started.id,
            status: started.status,
            consoleUrl: started.consoleUrl ?? null,
          };

          process.stdout.write(`${JSON.stringify(result)}\n`);
        }

        return;
      }

      status.start('Building');

      const deadline = Date.now() + waitTimeoutSeconds * 1000;
      const build = await followBuild({
        client,
        target,
        buildId: started.id,
        timeoutSeconds: waitTimeoutSeconds,
        deadline,
        status,
      });

      if (build.status !== 'SUCCEEDED') {
        const reason = build.errorCode === null ? undefined : buildErrors[build.errorCode];
        const code = build.errorCode ?? build.status;

        throw new Error(
          withBuildAddress({
            message: `${reason ?? 'The build did not succeed.'} (${code}, build ${build.id})`,
            build,
          }),
        );
      }

      status.succeed('Build succeeded');
      await followDeployment({ client, target, build, deadline, status });

      const deployed = (await findApplication({ client, target })) ?? application;

      status.succeed('Deployed');

      if (json) {
        const result = {
          app: target.app,
          buildId: build.id,
          status: build.status,
          url: deployed.url,
          consoleUrl: build.consoleUrl ?? null,
        };

        process.stdout.write(`${JSON.stringify(result)}\n`);

        return;
      }

      if (deployed.url !== null) {
        process.stdout.write(`${deployed.url}\n`);
      }
    } finally {
      await archive.remove();
    }
  } catch (error) {
    status.stop();

    throw error;
  }
};

/**
 * Packs a directory, uploads it and starts a build that deploys the application. Progress goes to standard error;
 * standard output carries only the result, so it can be piped. With `all`, every application in rdc.yaml is
 * deployed in turn and the first failure stops the rest.
 */
export const deployApplication = async ({
  project,
  app,
  directory,
  all,
  create,
  apiUrl,
  json,
  debug,
  waitTimeoutSeconds,
  signal,
}: {
  project: string | undefined;
  app: string | undefined;
  directory: string | undefined;
  all: boolean;
  create: NewApplication | null;
  apiUrl: string | undefined;
  json: boolean;
  debug: boolean;
  waitTimeoutSeconds: number | null;
  signal: AbortSignal;
}) => {
  const targets = await resolveDeployTargets({ project, app, directory, all, choose: chooseInTerminal({ signal }) });
  const credentials = await requestCredentials(apiUrl);
  const client: AppClient = { endpoint: credentials.endpoint, token: credentials.token, debug, signal };

  for (const resolved of targets) {
    await deployTarget({ client, resolved, create, json, waitTimeoutSeconds, signal });
  }
};
