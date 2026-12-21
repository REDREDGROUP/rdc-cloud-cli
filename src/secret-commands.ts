import { type Command, InvalidArgumentError, Option } from 'commander';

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

export const runCommandNames = ['run', 'runtime'];

const scopeOption = () =>
  new Option('--scope <scope>', 'Secret scope (default: application)').choices([
    'application',
    'shared',
    'workspace-defaults',
  ]);

export const registerInitCommand = ({ program, signal }: { program: Command; signal: AbortSignal }) => {
  selectionCommand(
    program
      .command('init')
      .summary('Create, change or confirm rdc.yaml for this repository')
      .description(
        'Select the Envault environment for this repository and save it in rdc.yaml, or confirm the rdc.yaml already there',
      ),
  )
    .option('--yes', 'Use the rdc.yaml already there without a prompt')
    .addHelpText(
      'after',
      '\nrdc.yaml holds no secret values and is meant to be committed. The nearest rdc.yaml above the current directory applies.',
    )
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<SelectionOptions>();
      const { initProject } = await import('./init.js');
      await initProject({ ...options, yes: options.yes === true, signal });
    });
};

export const registerSecretCommands = ({
  program,
  runtimeCommand,
  signal,
}: {
  program: Command;
  runtimeCommand: string[];
  signal: AbortSignal;
}) => {
  const secret = program
    .command('secret')
    .aliases(['secrets', 'envault'])
    .description('Envault: read, change and inject secrets')
    .addHelpText(
      'after',
      '\nSelections are saved under ~/.rdc for the current directory, or shared in rdc.yaml by rdc init.\nSubfolders inherit the nearest selection; in one directory rdc.yaml wins.',
    )
    .action(() => {
      secret.outputHelp();
    });
  selectionCommand(
    secret
      .command('configure')
      .helpGroup('Setup:')
      .summary('Select the environment for this directory, for you only')
      .description(
        'Select the Envault environment for this directory and save it for you only; use rdc init to share it',
      ),
  ).action(async (_options, command: Command) => {
    const { configureSecrets } = await import('./secret-configure.js');
    await configureSecrets({ ...command.optsWithGlobals<SelectionOptions>(), signal });
  });
  secret
    .command('status')
    .helpGroup('Setup:')
    .summary('Show the environment selected for this directory')
    .description('Show the Envault selection for this directory and the directory it was saved in')
    .option('--json', 'Print the selection as JSON')
    .action(async (options: { json?: boolean }) => {
      const { showSecretStatus } = await import('./secret-status.js');
      await showSecretStatus({ json: options.json === true });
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
};
