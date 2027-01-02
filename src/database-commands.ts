import type { Command } from 'commander';
import { registerDatabaseAccessCommands } from './database-access-commands.js';
import { waitTimeoutOption } from './wait-option.js';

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
  rdb: 'Relational Database (PostgreSQL): options, create, allow, revoke, allowlist',
  mdb: 'Memory Database (Redis): options, create, allow, revoke, allowlist',
};

export const registerDatabaseCommands = ({ program, signal }: { program: Command; signal: AbortSignal }) => {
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
    registerDatabaseAccessCommands({ parent: database, kind, signal });
  }
};
