import { type Command, InvalidArgumentError, Option } from 'commander';
import type { DatabaseKind } from './database-api.js';

type DatabaseAccessOptions = {
  project: string;
  expire?: number;
  noExpire?: boolean;
  ip?: string;
  name?: string;
  apiUrl?: string;
  json?: boolean;
  debug?: boolean;
};

const MAX_DURATION_MINUTES = 120;
const WAIT_TIMEOUT_MS = 60000;
const CHOOSE_DURATION =
  'Choose one of these:\n  --expire 30m                 allow your IP address from 1m to 2h\n  --no-expire --name <name>    save a permanent entry\nNothing was changed.';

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

// Commander reads --no-<name> as the opposite of --<name> and would keep only the last of the two.
const createNoExpireOption = (description: string) => {
  const option = new Option('--no-expire', description);
  option.negate = false;

  return option;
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
    isPermanent: options.noExpire === true,
    address: options.ip,
    name: options.name,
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
      'Allow the public IP address you run this from until --expire ends, and wait until the database accepts it. With --no-expire, save an entry in the IP allowlist instead',
    )
    .argument('<database>', 'Database UUID or exact name')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--expire <duration>', 'How long to allow it, from 1m to 2h, for example 30m', parseDuration)
    .addOption(createNoExpireOption('Allow it permanently as a saved entry (needs rdc login and --name)'))
    .option('--name <name>', 'Name of the saved entry, with --no-expire')
    .option('--ip <address>', 'IP address or CIDR range to save, with --no-expire; defaults to your own')
    .option('--json', 'Print the result as JSON')
    .action(async (database: string, _options, command: Command) => {
      const { scope, durationMinutes, isPermanent, address, name } = readScope({ kind, database, command, signal });
      const hasDuration = durationMinutes !== undefined;
      const hasEntryOption = address !== undefined || name !== undefined;

      if (hasDuration === isPermanent) {
        throw new Error(CHOOSE_DURATION);
      }

      if (hasDuration) {
        if (hasEntryOption) {
          throw new Error('--ip and --name are only for --no-expire. --expire allows your own address.');
        }

        const { allowDatabaseAccess } = await import('./database-access.js');
        await allowDatabaseAccess({ ...scope, durationMinutes, waitTimeoutMs: WAIT_TIMEOUT_MS });
        return;
      }

      if (!name?.trim()) {
        throw new Error('Name the saved entry so others know what it is: --name office. Nothing was changed.');
      }

      const { addAllowlistEntry } = await import('./database-allowlist.js');
      await addAllowlistEntry({ ...scope, name: name.trim(), address: address ?? null });
    });
  parent
    .command('revoke')
    .summary('Revoke the temporary access of your IP address')
    .description(
      'Revoke the temporary access you opened from this IP address. With --no-expire, remove a saved entry instead',
    )
    .argument('<database>', 'Database UUID or exact name')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .addOption(createNoExpireOption('Remove a saved entry (needs rdc login and --ip)'))
    .option('--ip <address>', 'IP address or CIDR range of the saved entry, with --no-expire')
    .option('--json', 'Print the result as JSON')
    .action(async (database: string, _options, command: Command) => {
      const { scope, isPermanent, address } = readScope({ kind, database, command, signal });

      if (!isPermanent) {
        if (address !== undefined) {
          throw new Error('--ip is only for --no-expire. Without it, only your own temporary access is revoked.');
        }

        const { revokeDatabaseAccess } = await import('./database-access.js');
        await revokeDatabaseAccess(scope);
        return;
      }

      if (address === undefined) {
        throw new Error('Specify the saved entry to remove with --ip <address>. Nothing was changed.');
      }

      const { removeAllowlistEntry } = await import('./database-allowlist.js');
      await removeAllowlistEntry({ ...scope, address });
    });
  parent
    .command('allowlist')
    .summary('List the IP addresses that can connect')
    .description('List saved IP allowlist entries and active temporary access')
    .argument('<database>', 'Database UUID or exact name')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--json', 'Print the allowlist as JSON')
    .action(async (database: string, _options, command: Command) => {
      const { scope } = readScope({ kind, database, command, signal });
      const { listAllowlist } = await import('./database-allowlist.js');

      await listAllowlist(scope);
    });
};
