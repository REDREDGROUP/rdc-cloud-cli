import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { assertUserToken } from './request-credentials.js';
import { secretClient } from './secret-client.js';
import { resolveSecretTarget } from './secret-target.js';

const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const MAX_SECRETS = 100;
const MAX_VALUE_LENGTH = 16384;

const resultSchema = z.object({ created: z.array(z.string()), updated: z.array(z.string()) });
type SecretInput = { name: string; value: string; description?: string };

const validateName = (name: string) => {
  const isValidName = SECRET_NAME_PATTERN.test(name) && name.length <= 100;
  if (!isValidName) {
    throw new Error(`Invalid key ${JSON.stringify(name)}. Use uppercase letters, digits and underscores.`);
  }
};

const validateSecret = ({ name, value }: { name: string; value: string }) => {
  validateName(name);

  const isValueTooLong = value.length > MAX_VALUE_LENGTH;
  if (isValueTooLong || value.includes('\0')) {
    throw new Error(`The value of ${name} must be at most 16384 characters without NUL characters.`);
  }
};

const readStandardInput = async (name: string) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_VALUE_LENGTH * 4 + 2) {
      throw new Error(`The value of ${name} must be at most 16384 characters.`);
    }

    chunks.push(buffer);
  }

  // echo and here-strings add one line ending that is not part of the value.
  const value = Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
  // A closed or forgotten pipe must not overwrite a stored value with an empty one.
  if (value === '') {
    throw new Error(`No value for ${name} on standard input. Use --from-file with ${name}= to store an empty value.`);
  }

  return value;
};

const readValue = async ({ name, signal }: { name: string; signal: AbortSignal }) => {
  if (!process.stdin.isTTY) {
    return readStandardInput(name);
  }

  if (!process.stderr.isTTY) {
    throw new Error('Pipe the value through standard input, for example: printf %s "$VALUE" | rdc secret set KEY');
  }

  const { password } = await import('@inquirer/prompts');
  return password({ message: `Value for ${name}`, mask: '*' }, { signal, output: process.stderr });
};

const readSecretsFile = async (path: string) => {
  const contents = await readFile(path, 'utf8').catch(() => {
    throw new Error(`Cannot read ${path}.`);
  });

  return Object.entries(parseEnv(contents)).map(([name, value]) => ({ name, value: String(value) }));
};

const collectSecrets = async ({
  key,
  fromFile,
  description,
  signal,
}: {
  key?: string;
  fromFile?: string;
  description?: string;
  signal: AbortSignal;
}): Promise<SecretInput[]> => {
  if (key && fromFile) {
    throw new Error('Use either a key or --from-file, not both.');
  }

  if (fromFile) {
    if (description !== undefined) {
      throw new Error('--description can only be used with a single key.');
    }

    const secrets = await readSecretsFile(fromFile);
    if (secrets.length === 0) {
      throw new Error(`${fromFile} contains no keys.`);
    }

    return secrets;
  }

  if (!key) {
    throw new Error('Specify a key, for example: rdc secret set API_URL, or use --from-file <path>.');
  }

  validateName(key);
  const value = await readValue({ name: key, signal });

  return [{ name: key, value, description }];
};

export const setSecrets = async ({
  key,
  apiUrl,
  debug,
  workspace,
  scope,
  group,
  environment,
  fromFile,
  description,
  json,
  signal,
}: {
  key?: string;
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  scope?: string;
  group?: string;
  environment?: string;
  fromFile?: string;
  description?: string;
  json: boolean;
  signal: AbortSignal;
}) => {
  const client = await secretClient({ apiUrl, debug: debug === true, signal });

  assertUserToken({ isServiceAccount: client.isServiceAccount, hint: null });

  const target = await resolveSecretTarget({
    endpoint: client.endpoint,
    workspace,
    scope,
    group,
    environment,
    signal,
  });
  const secrets = await collectSecrets({ key, fromFile, description, signal });
  if (secrets.length > MAX_SECRETS) {
    throw new Error(`At most ${MAX_SECRETS} keys can be set at once.`);
  }

  for (const secret of secrets) {
    validateSecret(secret);
  }

  const result = await client.request({
    path: `/v1/workspaces/${target.workspaceId}/envault/secrets?${target.query}`,
    method: 'PUT',
    schema: resultSchema,
    body: { secrets },
  });
  signal.throwIfAborted();

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  for (const name of result.created) {
    process.stdout.write(`Created ${name}\n`);
  }

  for (const name of result.updated) {
    process.stdout.write(`Updated ${name}\n`);
  }

  console.error(`Saved in ${target.label}. Containers receive new values on their next start or redeploy.`);
};
