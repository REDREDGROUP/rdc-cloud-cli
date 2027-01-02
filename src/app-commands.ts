import { type Command, InvalidArgumentError, Option } from 'commander';
import { registerDomainCommands } from './domain-commands.js';
import { parseTimeoutSeconds } from './wait-option.js';

type AppDeployOptions = {
  project?: string;
  app?: string;
  all?: boolean;
  apiUrl?: string;
  json?: boolean;
  wait: boolean;
  debug?: boolean;
  timeout: number;
  create?: boolean;
  region?: string;
  cpu?: number;
  memory?: number;
};

type AppInitOptions = { project?: string; name?: string; directory?: string; apiUrl?: string; debug?: boolean };

const parsePositiveNumber = (value: string) => {
  const parsed = Number(value);
  const isValid = Number.isFinite(parsed) && parsed > 0;

  if (!isValid) {
    throw new InvalidArgumentError('Use a number greater than 0.');
  }

  return parsed;
};

const readNewApplication = (options: AppDeployOptions) => {
  if (options.create !== true) {
    return null;
  }

  if (options.all === true) {
    throw new Error('--create makes one application. Use it with --app, not with --all.');
  }

  const { region, cpu, memory } = options;

  if (region === undefined || cpu === undefined || memory === undefined) {
    throw new Error('--create needs --region, --cpu and --memory. Console lists the regions and sizes on offer.');
  }

  return { region, cpuCores: cpu, memoryMb: memory };
};

export const registerAppCommands = ({ program, signal }: { program: Command; signal: AbortSignal }) => {
  const app = program.command('ca').description('Cloud App: deploy source code as a running application');
  app.action(() => {
    app.outputHelp();
  });
  app
    .command('init')
    .summary('Save an application this repository deploys to in rdc.yaml')
    .description(
      'Choose the project and application from your account and save them with the directory to deploy in rdc.yaml, so rdc ca deploy needs no options. Run it once for each application the repository holds. With --project and --name nothing is asked and no sign-in is needed.',
    )
    .option('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--name <name>', 'Application name in that project')
    .option('--directory <path>', 'Directory to deploy (default: the current directory)')
    .addHelpText('after', '\nrdc.yaml holds no secret values and is meant to be committed.')
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<AppInitOptions>();
      const { initApplication } = await import('./app-init.js');

      await initApplication({
        project: options.project,
        name: options.name,
        directory: options.directory,
        apiUrl: options.apiUrl,
        debug: options.debug === true,
        prompt: null,
        signal,
      });
    });
  app
    .command('deploy')
    .summary('Build a directory and deploy it as the application')
    .description(
      'Pack a directory, upload it, build it and deploy the result, then wait until the new version is running. Without options the target comes from rdc.yaml (see rdc ca init). When rdc.yaml lists several applications, --app picks one by name and --all deploys each in turn. In a Git repository the files Git ignores are left out.',
    )
    .argument('[directory]', 'Directory to deploy (default: the one in rdc.yaml, or the current directory)')
    .option('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--app <name>', 'Application listed in rdc.yaml, or any application UUID or exact name')
    .option('--all', 'Deploy every application listed in rdc.yaml, one after another')
    .option('--create', 'Create the application when the project has none with this name')
    .option('--region <region>', 'Region for --create')
    .option('--cpu <cores>', 'vCPU for --create', parsePositiveNumber)
    .option('--memory <mb>', 'Memory in MB for --create', parsePositiveNumber)
    .option('--no-wait', 'Return once the build has started instead of following it to the end')
    .option('--json', 'Print the result as JSON on standard output')
    .addOption(
      new Option('--timeout <seconds>', 'Maximum time to follow the build and its deployment')
        .default(900)
        .argParser(parseTimeoutSeconds),
    )
    .addHelpText(
      'after',
      '\nExamples:\n  rdc ca init\n  rdc ca deploy\n  rdc ca deploy --app web\n  rdc ca deploy --all\n  rdc ca deploy ./apps/web --project <project-uuid> --app web\n  rdc ca deploy --create --region <region> --cpu 1 --memory 512\n\nProgress is written to standard error; standard output carries the application URL or the JSON result, one line for each application.',
    )
    .action(async (directory: string | undefined, _options, command: Command) => {
      const options = command.optsWithGlobals<AppDeployOptions>();
      const { deployApplication } = await import('./app-deploy.js');

      await deployApplication({
        project: options.project,
        app: options.app,
        directory,
        all: options.all === true,
        create: readNewApplication(options),
        apiUrl: options.apiUrl,
        json: options.json === true,
        debug: options.debug === true,
        waitTimeoutSeconds: options.wait ? options.timeout : null,
        signal,
      });
    });
  registerDomainCommands({ parent: app, product: 'ca', signal });
};
