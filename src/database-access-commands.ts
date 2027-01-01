import { type Command, InvalidArgumentError } from 'commander';
import type { DatabaseKind } from './database-api.js';

type DatabaseAccessOptions = {
  project: string;
  expire?: number;
  apiUrl?: string;
  json?: boolean;
  debug?: boolean;
};

const MAX_DURATION_MINUTES = 120;
const WAIT_TIMEOUT_MS = 60000;

const parseDuration = (value: string) => {
  const match = /^(\d{1,3})(m|h)$/.exec(value);
  const amount = Number(match?.[1]);
  const minutes = match?.[2] === 'h' ? amount * 60 : amount;
  const isValid = minutes >= 1 && minutes <= MAX_DURATION_MINUTES;

  if (!isValid) {
    throw new InvalidArgumentError('Use minutes or hours from 1m to 2h, for example 30m.');
  }

  return minutes;
};

const readScope = ({
  kind,
  database,
  command,
  signal,
}: {
  kind: DatabaseKind;
  database: string;
  command: Command;
  signal: AbortSignal;
}) => {
  const options = command.optsWithGlobals<DatabaseAccessOptions>();

  return {
    scope: {
      kind,
      database,
      project: options.project,
      apiUrl: options.apiUrl,
      json: options.json === true,
      debug: options.debug === true,
      signal,
    },
    durationMinutes: options.expire,
  };
};

export const registerDatabaseAccessCommands = ({
  parent,
  kind,
  signal,
}: {
  parent: Command;
  kind: DatabaseKind;
  signal: AbortSignal;
}) => {
  parent
    .command('allow')
    .summary('Allow your IP address for a limited time')
    .description(
      'Allow the public IP address you run this from until --expire ends, and wait until the database accepts it',
    )
    .argument('<database>', 'Database UUID or exact name')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--expire <duration>', 'Required: how long to allow it, from 1m to 2h, for example 30m', parseDuration)
    .option('--json', 'Print the result as JSON')
    .action(async (database: string, _options, command: Command) => {
      const { scope, durationMinutes } = readScope({ kind, database, command, signal });

      if (durationMinutes === undefined) {
        throw new Error(
          'Choose how long to allow this IP address:\n  --expire 30m    from 1m to 2h\nNothing was changed.',
        );
      }

      const { allowDatabaseAccess } = await import('./database-access.js');
      await allowDatabaseAccess({ ...scope, durationMinutes, waitTimeoutMs: WAIT_TIMEOUT_MS });
    });
  parent
    .command('revoke')
    .summary('Revoke the temporary access of your IP address')
    .description('Revoke the temporary access you opened from this IP address; saved allowlist entries are not changed')
    .argument('<database>', 'Database UUID or exact name')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--json', 'Print the result as JSON')
    .action(async (database: string, _options, command: Command) => {
      const { scope } = readScope({ kind, database, command, signal });
      const { revokeDatabaseAccess } = await import('./database-access.js');

      await revokeDatabaseAccess(scope);
    });
};
