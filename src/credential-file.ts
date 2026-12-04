import { randomUUID } from 'node:crypto';
import { link, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { ensureConfigDirectory, getConfigDirectory } from './config-directory.js';
import {
  type CredentialMetadata,
  credentialMetadataError,
  credentialStorageError,
  loginExistsError,
} from './credential-record.js';

export const credentialPath = () => join(getConfigDirectory(), 'credentials.json');

export const readCredentialFile = async (): Promise<unknown> => {
  let contents: string;
  try {
    contents = await readFile(credentialPath(), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw credentialStorageError();
  }
  try {
    const record: unknown = JSON.parse(contents);
    return record ?? {};
  } catch {
    throw credentialMetadataError();
  }
};

export const withCredentialLock = async <T>(operation: () => Promise<T>) => {
  let release: () => Promise<void>;
  try {
    const directory = await ensureConfigDirectory();
    release = await lockfile.lock(directory, {
      lockfilePath: join(directory, 'credentials.lock'),
      retries: { retries: 20, minTimeout: 50, maxTimeout: 250 },
    });
  } catch {
    throw credentialStorageError();
  }
  try {
    const result = await operation();
    return result;
  } finally {
    // A committed login must not be revoked because lock cleanup failed.
    await release().catch(() => undefined);
  }
};

export const commitCredentialMetadata = async (metadata: CredentialMetadata) => {
  const temporary = join(getConfigDirectory(), `.credentials-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(metadata)}\n`, { mode: 0o600, flag: 'wx' });
    await link(temporary, credentialPath());
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw loginExistsError();
    }
    throw credentialStorageError();
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
};
