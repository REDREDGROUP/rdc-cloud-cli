import { randomUUID } from 'node:crypto';
import { link, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
export const writeSecretFile = async ({
  path,
  data,
  force = false,
  signal,
}: {
  path: string;
  data: string;
  force?: boolean;
  signal: AbortSignal;
}) => {
  const temporary = join(dirname(path), `.rdc-${randomUUID()}.tmp`);
  try {
    signal.throwIfAborted();
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600, signal });
    signal.throwIfAborted();
    if (force) {
      await rename(temporary, path);
    } else {
      await link(temporary, path);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new Error('Output exists. Choose another path or explicitly use --force.');
    }
    throw new Error('Unable to write output. Check the directory and file permissions.');
  } finally {
    await rm(temporary, { force: true });
  }
};
