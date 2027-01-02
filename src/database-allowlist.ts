import { z } from 'zod';
import {
  assertTarget,
  type DatabaseAccessScope,
  formatAddress,
  formatTime,
  sendDatabaseAccessRequest,
  warn,
} from './database-access-request.js';
import { formatTable } from './text-table.js';

const ALLOWLIST_PATH = 'allowlist-entries';
const USER_TOKEN_HINT =
  'Saved allowlist entries need a user login: run rdc login. In CI, allow the address for a limited time with --expire.';

const entrySchema = z.object({ name: z.string(), address: z.string() });
const addedSchema = z.object({ status: z.enum(['ADDED', 'ALREADY_ALLOWED']), entry: entrySchema });
const removedSchema = z.object({ entry: entrySchema });
const allowlistSchema = z.object({
  enabled: z.boolean(),
  allowInternalGateway: z.boolean(),
  entries: z.array(entrySchema),
  temporaryAccesses: z.array(
    z.object({
      id: z.uuid(),
      address: z.string(),
      openedBy: z.object({ type: z.string(), name: z.string().nullable() }),
      expiresAt: z.iso.datetime(),
    }),
  ),
});

// Names are written by other members, so control characters must not reach the terminal.
const formatName = ({ name }: { name: string }) => name.replace(/\p{C}+/gu, ' ').trim() || '-';

const writeJson = (value: unknown) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

export const addAllowlistEntry = async ({
  name,
  address,
  ...scope
}: DatabaseAccessScope & { name: string; address: string | null }) => {
  assertTarget(scope);

  const { kind, database } = scope;
  const { status, entry } = await sendDatabaseAccessRequest({
    scope,
    method: 'POST',
    path: ALLOWLIST_PATH,
    userTokenHint: USER_TOKEN_HINT,
    body: address === null ? { name } : { name, address },
    expectedStatus: 201,
    schema: addedSchema,
    lostResponse: 'The entry may have been added. Run the command again; repeating it is safe.',
  });
  const savedAddress = formatAddress(entry);
  const savedName = formatName(entry);

  if (status === 'ALREADY_ALLOWED') {
    warn(
      `${address ?? 'Your IP address'} is already allowed permanently on ${database} by "${savedName}" (${savedAddress}). Nothing was added.`,
    );
  }

  if (scope.json) {
    writeJson({ status, entry });
    return;
  }

  if (status === 'ADDED') {
    process.stdout.write(
      `${savedAddress} is allowed permanently on ${database} as "${savedName}". New connections are accepted within a few seconds.\nRemove it with: rdc ${kind} revoke ${database} --project ${scope.project} --no-expire --ip ${savedAddress}\n`,
    );
  }
};

export const removeAllowlistEntry = async ({ address, ...scope }: DatabaseAccessScope & { address: string }) => {
  assertTarget(scope);

  const { entry } = await sendDatabaseAccessRequest({
    scope,
    method: 'DELETE',
    path: `${ALLOWLIST_PATH}?${new URLSearchParams({ address })}`,
    userTokenHint: USER_TOKEN_HINT,
    body: undefined,
    expectedStatus: 200,
    schema: removedSchema,
    lostResponse: 'The entry may have been removed. Check it with the allowlist command.',
  });

  if (scope.json) {
    writeJson({ entry });
    return;
  }

  process.stdout.write(
    `Removed "${formatName(entry)}" (${formatAddress(entry)}) from the IP allowlist of ${scope.database}. Connected sessions stay open.\n`,
  );
};

export const listAllowlist = async (scope: DatabaseAccessScope) => {
  assertTarget(scope);

  const allowlist = await sendDatabaseAccessRequest({
    scope,
    method: 'GET',
    path: ALLOWLIST_PATH,
    userTokenHint: USER_TOKEN_HINT,
    body: undefined,
    expectedStatus: 200,
    schema: allowlistSchema,
    lostResponse: 'Run the command again.',
  });

  if (scope.json) {
    writeJson(allowlist);
    return;
  }

  if (!allowlist.enabled) {
    process.stdout.write(`The IP allowlist of ${scope.database} is off, so every address can connect.\n`);
    return;
  }

  const savedRows = allowlist.entries.map((entry) => [formatAddress(entry), formatName(entry), '-', 'never']);
  const temporaryRows = allowlist.temporaryAccesses.map((access) => [
    formatAddress(access),
    '-',
    formatName({ name: access.openedBy.name ?? '' }),
    formatTime(access),
  ]);
  const rows = [...savedRows, ...temporaryRows];

  if (rows.length > 0) {
    process.stdout.write(`${formatTable({ header: ['ADDRESS', 'NAME', 'OPENED BY', 'EXPIRES'], rows })}\n`);
  }

  if (allowlist.allowInternalGateway) {
    process.stdout.write('Connections through the RDC internal gateway are allowed.\n');
  }
};
