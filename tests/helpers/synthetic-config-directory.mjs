import assert from 'node:assert/strict';
import { chmod, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
export const getConfigDirectory = () => {
  assert.ok(process.env.RDC_TEST_CONFIG_DIR, 'Tests must isolate the credential directory');
  return resolve(process.env.RDC_TEST_CONFIG_DIR);
};
export const ensureConfigDirectory = async () => {
  const directory = getConfigDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  return directory;
};
