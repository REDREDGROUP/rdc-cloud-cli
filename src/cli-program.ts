import { readFile } from 'node:fs/promises';
import { Command, InvalidArgumentError, Option } from 'commander';
import { DEFAULT_API_URL } from './api-endpoint.js';
import { cliVersion } from './user-agent.js';

type SelectionOptions = {
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  group?: string;
  environment?: string;
  scope?: string;
  format?: string;
  output?: string;
  stdout?: boolean;
  force?: boolean;
  json?: boolean;
  fromFile?: string;
  description?: string;
  yes?: boolean;
  limit?: number;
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
  rdb: 'Relational Database (PostgreSQL): options, create',
  mdb: 'Memory Database (Redis): options, create',
};

const addDatabaseCommands = ({ program, signal }: { program: Command; signal: AbortSignal }) => {
  for (const kind of ['rdb', 'mdb'] as const) {
    const database = program.command(kind).description(databaseDescriptions[kind]);
    database.action(() => {
      database.outputHelp();
    });
    database
      .command('options')
      .summary('List plans, prices, servers and versions')
      .description('List plans, prices, servers and versions you can use in a project')
      .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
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
      .summary('Review the price, confirm and create')
      .description('Review the price, confirm and create; returns acceptance, not completion')
      .argument('<name>', 'Resource name, unique within the workspace; cannot be changed')
      .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
      .requiredOption('--plan <plan>', 'Plan name or ID from the options command')
      .option('--server <server>', 'Server name or ID; optional when one server offers the plan')
      .option('--engine-version <version>', 'Engine version or ID; defaults to the default version')
      .option('--yes', 'Create without a confirmation prompt')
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

const parseHistoryLimit = (value: string) => {
  const limit = Number(value);
  const isValidLimit = Number.isInteger(limit) && limit >= 1 && limit <= 100;

  if (!isValidLimit) {
    throw new InvalidArgumentError('Use a whole number from 1 to 100.');
  }

  return limit;
};

const runCommandNames = ['run', 'runtime'];

const scopeOption = () =>
  new Option('--scope <scope>', 'Secret scope (default: application)').choices([
    'application',
    'shared',
    'workspace-defaults',
  ]);

export const createProgram = (signal: AbortSignal, runtimeCommand: string[], hasSeparator: boolean) => {
  const program = new Command()
    .name('rdc')
    .description('RDC Cloud CLI')
    .usage('<group> <command> [options]')
    .version(cliVersion, '-V, --version', 'Show the installed version')
    .helpOption('-h, --help', 'Show help')
    .configureHelp({ showGlobalOptions: true })
    .option('--api-url <url>', 'Developer API endpoint')
    .option('--debug', 'Print request diagnostics to standard error')
    .exitOverride()
    .showHelpAfterError()
    .addHelpText(
      'after',
      '\nExamples:\n  rdc login\n  rdc ce redeploy <resource> --project <project-uuid> --image-tag v1.2.0 --wait --logs\n  rdc ce restart <resource> --project <project-uuid>\n  rdc rdb options --project <project-uuid>\n  rdc rdb create app-database --project <project-uuid> --plan <plan>\n  rdc secret configure\n  rdc secret list\n  printf %s "$VALUE" | rdc secret set API_URL\n  rdc secret run -- npm run dev\n\nRun "rdc <group> --help" for the commands and options of a group.\n\nEnvironment:\n  RDC_TOKEN  Use an access token instead of the saved login (default RDC API only).\n             Not saved or passed to runtime children. Unset it before rdc login.\n  RDC_NO_UPDATE_CHECK  Set to 1 to stop the daily update check in interactive terminals.\n\nDocumentation: https://docs.redredgroup.com',
    );

  program.hook('preAction', (_root, command) => {
    if (hasSeparator && !runCommandNames.includes(command.name())) {
      throw new Error('-- is supported only for rdc secret run.');
    }
  });
  program.action(() => {
    program.outputHelp();
  });
  program.commandsGroup('Account:');
  program
    .command('login')
    .summary('Sign in with browser approval')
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
      .summary(name === 'whoami' ? 'Show the authenticated account' : 'Sign out and revoke the active token')
      .description(
        name === 'whoami' ? 'Show the authenticated account' : 'Revoke the active token; clear its saved login if used',
      )
      .action(async (_options, command: Command) => {
        const { apiUrl, debug } = command.optsWithGlobals<SelectionOptions>();
        const { accountCommand } = await import('./account.js');
        await accountCommand({ command: name, apiUrl, debug: debug === true, signal });
      });
  }
  program.commandsGroup('Compute:');
  const ce = program.command('ce').description('Container Engine: redeploy, start, stop, restart');
  ce.action(() => {
    ce.outputHelp();
  });
  ce.command('redeploy')
    .summary('Redeploy with the saved configuration or a new image tag')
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
      .summary(lifecycleDescriptions[action])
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
  program.commandsGroup('Data:');
  addDatabaseCommands({ program, signal });
  program.commandsGroup('Secrets:');
  const secret = program
    .command('secret')
    .aliases(['secrets', 'envault'])
    .description('Envault: read, change and inject secrets')
    .addHelpText(
      'after',
      '\nSelections are saved under ~/.rdc for the current directory. Subfolders inherit the nearest selection.',
    )
    .action(() => {
      secret.outputHelp();
    });
  selectionCommand(
    secret
      .command('configure')
      .helpGroup('Setup:')
      .summary('Select the environment for this directory')
      .description('Select the Envault environment for this directory'),
  ).action(async (_options, command: Command) => {
    const { configureSecrets } = await import('./secret-configure.js');
    await configureSecrets({ ...command.optsWithGlobals<SelectionOptions>(), signal });
  });
  selectionCommand(secret.command('list').helpGroup('Read:').description('List secret key names without values'))
    .addOption(scopeOption())
    .option('--json', 'Print key metadata as JSON')
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<SelectionOptions>();
      const { listSecrets } = await import('./secret-list.js');
      await listSecrets({ ...options, json: options.json === true, signal });
    });
  selectionCommand(
    secret
      .command('set')
      .helpGroup('Change:')
      .summary('Create or replace secret values')
      .description('Create or replace secret values; read the value from standard input or a prompt')
      .argument('[key]', 'Key name; the value is read from standard input, or prompted in a terminal'),
  )
    .addOption(scopeOption())
    .option('--from-file <path>', 'Set every key in a dotenv file instead of a single key')
    .option('--description <text>', 'Purpose of the key (single key only)')
    .option('--json', 'Print created and updated key names as JSON')
    .addHelpText(
      'after',
      '\nValues are never accepted as arguments, so they stay out of shell history.\n\nExamples:\n  printf %s "$API_URL" | rdc secret set API_URL\n  rdc secret set API_URL\n  rdc secret set --from-file .env.production --group backend --environment production',
    )
    .action(async (key: string | undefined, _options, command: Command) => {
      const options = command.optsWithGlobals<SelectionOptions>();
      const { setSecrets } = await import('./secret-set.js');
      await setSecrets({ ...options, key, json: options.json === true, signal });
    });
  selectionCommand(
    secret.command('delete').helpGroup('Change:').description('Delete keys by name; restorable for 90 days'),
  )
    .argument('<keys...>', 'Key names to delete together')
    .addOption(scopeOption())
    .option('--yes', 'Delete without a confirmation prompt')
    .option('--json', 'Print the deleted key names as JSON')
    .action(async (keys: string[], _options, command: Command) => {
      const options = command.optsWithGlobals<SelectionOptions>();
      const { deleteSecrets } = await import('./secret-history.js');
      await deleteSecrets({ ...options, names: keys, yes: options.yes === true, json: options.json === true, signal });
    });
  selectionCommand(
    secret.command('restore').helpGroup('Change:').description('Restore deleted keys with their last value'),
  )
    .argument('<keys...>', 'Key names to restore')
    .addOption(scopeOption())
    .option('--json', 'Print the restored key names as JSON')
    .action(async (keys: string[], _options, command: Command) => {
      const options = command.optsWithGlobals<SelectionOptions>();
      const { restoreSecrets } = await import('./secret-history.js');
      await restoreSecrets({ ...options, names: keys, json: options.json === true, signal });
    });
  selectionCommand(
    secret.command('history').helpGroup('Read:').description('List who changed secrets, when and from where'),
  )
    .addOption(scopeOption())
    .addOption(new Option('--limit <count>', 'Number of changes to show').default(20).argParser(parseHistoryLimit))
    .option('--json', 'Print changes as JSON')
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<SelectionOptions>();
      const { listSecretHistory } = await import('./secret-history.js');
      await listSecretHistory({ ...options, limit: options.limit ?? 20, json: options.json === true, signal });
    });
  selectionCommand(
    secret
      .command('rollback')
      .helpGroup('Change:')
      .summary('Revert a change as a new change')
      .description('Revert a change from rdc secret history as a new change'),
  )
    .argument('<change-id>', 'Change ID from rdc secret history')
    .addOption(scopeOption())
    .option('--yes', 'Revert without a confirmation prompt')
    .option('--json', 'Print the new change ID as JSON')
    .action(async (changeId: string, _options, command: Command) => {
      const options = command.optsWithGlobals<SelectionOptions>();
      const { rollbackChange } = await import('./secret-history.js');
      await rollbackChange({ ...options, changeId, yes: options.yes === true, json: options.json === true, signal });
    });
  selectionCommand(
    secret.command('download').helpGroup('Use:').description('Download secrets to a file or standard output'),
  )
    .addOption(scopeOption())
    .addOption(new Option('--format <format>', 'Output format').choices(['dotenv', 'json']))
    .option('--output <path>', 'Destination file')
    .option('--stdout', 'Write secrets to standard output')
    .option('--force', 'Overwrite an existing output file')
    .action(async (_options, command: Command) => {
      const { downloadSecrets } = await import('./secret-download.js');
      await downloadSecrets({ ...command.optsWithGlobals<SelectionOptions>(), signal });
    });
  for (const name of runCommandNames) {
    // "runtime" is the earlier name; scripts still call it, so it stays without a help entry.
    selectionCommand(
      secret
        .command(name, { hidden: name === 'runtime' })
        .helpGroup('Use:')
        .summary('Run a command with secrets in its environment')
        .description('Run a command with secrets injected into its environment'),
    )
      .usage('[options] -- <command> [args...]')
      .addOption(scopeOption())
      .action(async (_options, command: Command) => {
        const { runtimeSecrets } = await import('./secret-runtime.js');
        process.exitCode = await runtimeSecrets({
          ...command.optsWithGlobals<SelectionOptions>(),
          command: runtimeCommand,
          signal,
        });
      });
  }
  program.commandsGroup('CLI:');
  program.helpCommand('help [command]', 'Show help for a command');
  program
    .command('update')
    .summary('Install the newest rdc release')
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
  program
    .command('version')
    .description('Show the installed version')
    .action(() => {
      console.log(cliVersion);
    });
  return program;
};
