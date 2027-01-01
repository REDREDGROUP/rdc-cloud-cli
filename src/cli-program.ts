import { Command } from 'commander';
import { registerAccountCommands } from './account-commands.js';
import { registerAppCommands } from './app-commands.js';
import { registerCliCommands } from './cli-commands.js';
import { registerContainerCommands } from './container-commands.js';
import { registerDatabaseCommands } from './database-commands.js';
import { registerInitCommand, registerSecretCommands, runCommandNames } from './secret-commands.js';
import { cliVersion } from './user-agent.js';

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
      '\nExamples:\n  rdc login\n  rdc init\n  rdc ce redeploy <resource> --project <project-uuid> --image-tag v1.2.0 --wait --logs\n  rdc ce restart <resource> --project <project-uuid>\n  rdc ca deploy\n  rdc rdb options --project <project-uuid>\n  rdc rdb create app-database --project <project-uuid> --plan <plan>\n  rdc rdb allow app-database --project <project-uuid> --expire 30m\n  rdc secret configure\n  rdc secret list\n  printf %s "$VALUE" | rdc secret set API_URL\n  rdc secret run -- npm run dev\n\nRun "rdc <group> --help" for the commands and options of a group.\n\nEnvironment:\n  RDC_TOKEN  Use an access token instead of the saved login (default RDC API only).\n             Not saved or passed to runtime children. Unset it before rdc login.\n  RDC_NO_UPDATE_CHECK  Set to 1 to stop the daily update check in interactive terminals.\n\nDocumentation: https://docs.redredgroup.com',
    );

  program.hook('preAction', (_root, command) => {
    if (hasSeparator && !runCommandNames.includes(command.name())) {
      throw new Error('-- is supported only for rdc secret run.');
    }
  });
  program.action(() => {
    program.outputHelp();
  });
  program.commandsGroup('Setup:');
  registerInitCommand({ program, signal });
  program.commandsGroup('Account:');
  registerAccountCommands({ program, signal });
  program.commandsGroup('Compute:');
  registerContainerCommands({ program, signal });
  registerAppCommands({ program, signal });
  program.commandsGroup('Data:');
  registerDatabaseCommands({ program, signal });
  program.commandsGroup('Secrets:');
  registerSecretCommands({ program, runtimeCommand, signal });
  program.commandsGroup('CLI:');
  registerCliCommands({ program, signal });

  return program;
};
