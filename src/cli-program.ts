import { readFile } from 'node:fs/promises';
import { Command, InvalidArgumentError, Option } from 'commander';
import { DEFAULT_API_URL } from './api-endpoint.js';
import { cliVersion } from './user-agent.js';

type SelectionOptions = {
  apiUrl?: string;
  workspace?: string;
  group?: string;
  environment?: string;
  scope?: string;
  format?: string;
  output?: string;
  stdout?: boolean;
  force?: boolean;
};

type ContainerCommandOptions = {
  project: string;
  apiUrl?: string;
  imageTag?: string;
  json?: boolean;
  wait?: boolean;
  logs?: boolean;
  debug?: boolean;
  timeout: number;
};

const lifecycleDescriptions = {
  start: 'Start a stopped container',
  stop: 'Stop a container without deleting it',
  restart: 'Restart a container with its current configuration',
};

const parseTimeoutSeconds = (value: string) => {
  const seconds = Number(value);
  const isValidTimeout = Number.isInteger(seconds) && seconds >= 10 && seconds <= 3600;

  if (!isValidTimeout) {
    throw new InvalidArgumentError('Use whole seconds from 10 to 3600.');
  }

  return seconds;
};

const waitTimeoutOption = () =>
  new Option('--timeout <seconds>', 'Maximum time to wait with --wait').default(900).argParser(parseTimeoutSeconds);

const runContainerCommand = async ({
  action,
  resourceId,
  command,
  signal,
}: {
  action: 'redeploy' | 'start' | 'stop' | 'restart';
  resourceId: string;
  command: Command;
  signal: AbortSignal;
}) => {
  const options = command.optsWithGlobals<ContainerCommandOptions>();
  const { runContainerAction } = await import('./container-action.js');

  await runContainerAction({
    action,
    resourceId,
    project: options.project,
    imageTag: options.imageTag ?? null,
    apiUrl: options.apiUrl,
    json: options.json === true,
    logs: options.logs === true,
    debug: options.debug === true,
    waitTimeoutSeconds: options.wait === true ? options.timeout : null,
    signal,
  });
};

type DatabaseCommandOptions = {
  project: string;
  apiUrl?: string;
  server?: string;
  plan: string;
  engineVersion?: string;
  yes?: boolean;
  json?: boolean;
  wait?: boolean;
  debug?: boolean;
  timeout: number;
};

const databaseDescriptions = {
  rdb: 'Create Relational Database (PostgreSQL) resources',
  mdb: 'Create Memory Database (Redis) resources',
};

const addDatabaseCommands = ({ program, signal }: { program: Command; signal: AbortSignal }) => {
  for (const kind of ['rdb', 'mdb'] as const) {
    const database = program.command(kind).description(databaseDescriptions[kind]);
    database.action(() => {
      database.outputHelp();
    });
    database
      .command('options')
      .description('List plans, prices, servers and versions you can use in a project')
      .requiredOption('--project <uuid>', 'Project UUID (not slug)')
      .option('--json', 'Print the options as JSON')
      .action(async (_options, command: Command) => {
        const options = command.optsWithGlobals<DatabaseCommandOptions>();
        const { listDatabaseOptions } = await import('./database-provisioning.js');
        await listDatabaseOptions({
          kind,
          project: options.project,
          apiUrl: options.apiUrl,
          json: options.json === true,
          debug: options.debug === true,
          signal,
        });
      });
    database
      .command('create')
      .description('Review the price, confirm and create; returns acceptance, not completion')
      .argument('<name>', 'Resource name, unique within the workspace; cannot be changed')
      .requiredOption('--project <uuid>', 'Project UUID (not slug)')
      .requiredOption('--plan <plan>', 'Plan name or ID from the options command')
      .option('--server <server>', 'Server name or ID; optional when one server offers the plan')
      .option('--engine-version <version>', 'Engine version or ID; defaults to the default version')
      .option('--yes', 'Create without the confirmation prompt')
      .option('--json', 'Print the proposal and result as JSON (requires --yes)')
      .option('--wait', 'Wait until the operation finishes; exit 1 if it fails')
      .addOption(waitTimeoutOption())
      .action(async (name: string, _options, command: Command) => {
        const options = command.optsWithGlobals<DatabaseCommandOptions>();
        const { createDatabase } = await import('./database-provisioning.js');
        await createDatabase({
          kind,
          name,
          project: options.project,
          selection: { server: options.server, plan: options.plan, engineVersion: options.engineVersion },
          apiUrl: options.apiUrl,
          yes: options.yes === true,
          json: options.json === true,
          debug: options.debug === true,
          waitTimeoutSeconds: options.wait === true ? options.timeout : null,
          signal,
        });
      });
  }
};

const selectionCommand = (command: Command) =>
  command
    .option('--workspace <uuid>', 'Workspace ID')
    .option('--group <name>', 'Envault group')
    .option('--environment <name>', 'Envault environment');

export const createProgram = (signal: AbortSignal, runtimeCommand: string[], hasSeparator: boolean) => {
  const program = new Command()
    .name('rdc')
    .description('RDC Cloud CLI — manage Envault secrets, Container Engine deployments and databases.')
    .version(cliVersion)
    .configureHelp({ showGlobalOptions: true })
    .option('--api-url <url>', 'Developer API endpoint')
    .option('--debug', 'Print request diagnostics to standard error')
    .exitOverride()
    .showHelpAfterError()
    .addHelpText(
      'after',
      '\nExamples:\n  rdc login\n  rdc ce redeploy <resource> --project <project-uuid> --image-tag v1.2.0 --wait --logs\n  rdc ce restart <resource> --project <project-uuid>\n  rdc rdb options --project <project-uuid>\n  rdc rdb create app-database --project <project-uuid> --plan <plan>\n  rdc secret configure\n  rdc secret runtime -- npm run dev\n\nEnvironment:\n  RDC_TOKEN  Use an access token instead of the saved login (default RDC API only).\n             Not saved or passed to runtime children. Unset it before rdc login.\n  RDC_NO_UPDATE_CHECK  Set to 1 to stop the daily update check in interactive terminals.\n\nDocumentation: https://docs.redredgroup.com',
    );

  program.hook('preAction', (_root, command) => {
    if (hasSeparator && command.name() !== 'runtime') {
      throw new Error('-- is supported only for rdc secret runtime.');
    }
  });
  program.action(() => {
    program.outputHelp();
  });
  program
    .command('login')
    .description('Sign in using browser approval; save your token in the OS vault')
    .option('--no-browser', 'Display the approval URL without opening a browser')
    .option('--device-name <name>', 'Label this CLI session')
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<{ apiUrl?: string; browser: boolean; deviceName?: string }>();
      const { login } = await import('./login.js');
      await login({
        apiUrl: options.apiUrl ?? DEFAULT_API_URL,
        noBrowser: !options.browser,
        deviceName: options.deviceName,
        signal,
      });
    });
  for (const name of ['whoami', 'logout'] as const) {
    program
      .command(name)
      .description(
        name === 'whoami' ? 'Show the authenticated account' : 'Revoke the active token; clear its saved login if used',
      )
      .action(async (_options, command: Command) => {
        const { apiUrl } = command.optsWithGlobals<SelectionOptions>();
        const { accountCommand } = await import('./account.js');
        await accountCommand({ command: name, apiUrl, signal });
      });
  }
  const ce = program.command('ce').description('Deploy, start, stop and restart Container Engine resources');
  ce.action(() => {
    ce.outputHelp();
  });
  ce.command('redeploy')
    .description('Redeploy one application with its saved configuration or a new image tag')
    .argument('<resource>', 'Container Engine resource UUID or exact name')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--image-tag <tag>', "Save and deploy this tag of the application's current image")
    .option('--json', 'Print the accepted operation as JSON')
    .option('--wait', 'Wait until the operation finishes; exit 1 if it fails')
    .option('--logs', 'Print deployment output while waiting (requires --wait)')
    .addOption(waitTimeoutOption())
    .action(async (resourceId: string, _options, command: Command) => {
      await runContainerCommand({ action: 'redeploy', resourceId, command, signal });
    });
  for (const action of ['start', 'stop', 'restart'] as const) {
    const lifecycle = ce
      .command(action)
      .description(`${lifecycleDescriptions[action]}; returns acceptance, not completion`)
      .argument('<resource>', 'Container Engine resource UUID or exact name')
      .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
      .option('--json', 'Print the accepted operation as JSON')
      .option('--wait', 'Wait until the operation finishes; exit 1 if it fails');

    if (action !== 'stop') {
      lifecycle.option('--logs', 'Print deployment output while waiting (requires --wait)');
    }

    lifecycle.addOption(waitTimeoutOption()).action(async (resourceId: string, _options, command: Command) => {
      await runContainerCommand({ action, resourceId, command, signal });
    });
  }
  addDatabaseCommands({ program, signal });
  const secret = program
    .command('secret')
    .aliases(['secrets', 'envault'])
    .description('Configure, download and inject Envault secrets')
    .addHelpText(
      'after',
      '\nSelections are saved under ~/.rdc for the current directory. Subfolders inherit the nearest selection.',
    )
    .action(() => {
      secret.outputHelp();
    });
  selectionCommand(secret.command('configure').description('Select the Envault environment for this directory')).action(
    async (_options, command: Command) => {
      const { configureSecrets } = await import('./secret-configure.js');
      await configureSecrets({ ...command.optsWithGlobals<SelectionOptions>(), signal });
    },
  );
  selectionCommand(secret.command('download').description('Download secrets to a file or standard output'))
    .option('--scope <scope>', 'Secret scope')
    .addOption(new Option('--format <format>', 'Output format').choices(['dotenv', 'json']))
    .option('--output <path>', 'Destination file')
    .option('--stdout', 'Write secrets to standard output')
    .option('--force', 'Overwrite an existing output file')
    .action(async (_options, command: Command) => {
      const { downloadSecrets } = await import('./secret-download.js');
      await downloadSecrets({ ...command.optsWithGlobals<SelectionOptions>(), signal });
    });
  selectionCommand(secret.command('runtime').description('Run a command with secrets injected into its environment'))
    .usage('[options] -- <command> [args...]')
    .option('--scope <scope>', 'Secret scope')
    .action(async (_options, command: Command) => {
      const { runtimeSecrets } = await import('./secret-runtime.js');
      process.exitCode = await runtimeSecrets({
        ...command.optsWithGlobals<SelectionOptions>(),
        command: runtimeCommand,
        signal,
      });
    });
  program
    .command('version')
    .description('Show the installed version')
    .action(() => {
      console.log(cliVersion);
    });
  program
    .command('update')
    .description('Install the newest rdc release with the package manager that installed it')
    .action(async () => {
      const { updateCommand } = await import('./update.js');
      process.exitCode = await updateCommand({ signal });
    });
  program
    .command('completion')
    .description('Print a shell completion script')
    .argument('<shell>', 'bash, zsh or fish')
    .action(async (shell: string) => {
      if (!['bash', 'zsh', 'fish'].includes(shell)) {
        throw new Error('Use rdc completion bash, zsh or fish.');
      }
      const script = await readFile(new URL(`../completions/rdc.${shell}`, import.meta.url), 'utf8');
      process.stdout.write(script);
    });
  return program;
};
