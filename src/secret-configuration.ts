import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { ensureConfigDirectory, getConfigDirectory } from './config-directory.js';
import { writeSecretFile } from './secret-file.js';

const selectionSchema = z.object({
  apiUrl: z.url(),
  workspace: z.uuid(),
  group: z.string().min(1),
  environment: z.string().min(1),
});
const configurationSchema = selectionSchema.extend({ directory: z.string().min(1) });
export type SecretConfiguration = z.infer<typeof selectionSchema>;

const getSelectionPath = (directory: string) => {
  const directoryHash = createHash('sha256').update(directory).digest('hex');
  return join(getConfigDirectory(), 'envault', `${directoryHash}.json`);
};

export const readSecretConfiguration = async () => {
  let directory = await realpath(process.cwd());
  while (true) {
    try {
      const contents = await readFile(getSelectionPath(directory), 'utf8');
      const configuration = configurationSchema.parse(JSON.parse(contents));
      if (configuration.directory !== directory) {
        throw new Error('Configuration directory mismatch.');
      }
      return configuration;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw new Error('Invalid Envault configuration. Run rdc secret configure again in the configured directory.');
      }
    }

    const parent = dirname(directory);
    if (parent === directory) {
      return null;
    }
    directory = parent;
  }
};

export const saveSecretConfiguration = async ({
  selection,
  signal,
}: {
  selection: SecretConfiguration;
  signal: AbortSignal;
}) => {
  const directory = await realpath(process.cwd());
  const configuration = configurationSchema.parse({ ...selection, directory });
  const root = await ensureConfigDirectory();
  const selections = join(root, 'envault');
  await mkdir(selections, { recursive: true, mode: 0o700 });
  await chmod(selections, 0o700);
  await writeSecretFile({
    path: getSelectionPath(directory),
    data: `${JSON.stringify(configuration, null, 2)}\n`,
    force: true,
    signal,
  });
};
