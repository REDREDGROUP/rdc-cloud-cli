import { chmod, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const getConfigDirectory = () => join(homedir(), '.rdc');

export const ensureConfigDirectory = async () => {
  const directory = getConfigDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  return directory;
};
