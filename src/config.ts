import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { normalizeApiUrl } from './api-endpoint.js';
import { commitCredentialMetadata, credentialPath, readCredentialFile, withCredentialLock } from './credential-file.js';
import {
  type CredentialMetadata,
  type Credentials,
  credentialMetadataError,
  credentialMetadataSchema,
  credentialMissingError,
  credentialStorageError,
  credentialsSchema,
  credentialVaultError,
  loginExistsError,
} from './credential-record.js';
import { credentialVault } from './credential-vault.js';

export { normalizeApiUrl } from './api-endpoint.js';
export type { Credentials } from './credential-record.js';

const persistCredentials = async (credentials: Credentials) => {
  const validated = credentialsSchema.parse(credentials);
  const normalized = { ...validated, apiUrl: normalizeApiUrl(validated.apiUrl) };
  const metadata: CredentialMetadata = {
    version: 1,
    storage: 'os-keyring',
    credentialId: randomUUID(),
    apiUrl: normalized.apiUrl,
    expiresAt: normalized.expiresAt,
  };
  const vault = await credentialVault(metadata);
  const payload = JSON.stringify(normalized);
  try {
    await vault.write(payload);
    const verified = await vault.read();
    if (verified !== payload) {
      throw credentialVaultError();
    }
    await commitCredentialMetadata(metadata);
  } catch (error) {
    // This random entry belongs only to this uncommitted attempt.
    await vault.remove().catch(() => undefined);
    throw error;
  }
};

const readVaultCredentials = async (metadata: CredentialMetadata) => {
  const vault = await credentialVault(metadata);
  const payload = await vault.read();
  try {
    const credentials = credentialsSchema.parse(JSON.parse(payload ?? 'null'));
    if (credentials.apiUrl !== metadata.apiUrl || credentials.expiresAt !== metadata.expiresAt) {
      throw credentialMissingError();
    }
    normalizeApiUrl(credentials.apiUrl);
    return credentials;
  } catch {
    throw credentialMissingError();
  }
};

export const readCredentials = async () =>
  withCredentialLock(async () => {
    const record = await readCredentialFile();
    if (record === null) {
      return null;
    }
    const metadata = credentialMetadataSchema.safeParse(record);
    if (!metadata.success) {
      throw credentialMetadataError();
    }
    return readVaultCredentials(metadata.data);
  });

export const saveCredentials = async (credentials: Credentials) =>
  withCredentialLock(async () => {
    if ((await readCredentialFile()) !== null) {
      throw loginExistsError();
    }
    await persistCredentials(credentials);
  });

export const clearCredentials = async (expected: Credentials) =>
  withCredentialLock(async () => {
    const record = await readCredentialFile();
    if (record === null) {
      return;
    }
    const metadata = credentialMetadataSchema.safeParse(record);
    if (!metadata.success) {
      throw credentialMetadataError();
    }
    const current = await readVaultCredentials(metadata.data);
    if (current.apiUrl !== expected.apiUrl || current.token !== expected.token) {
      throw new Error('The saved login changed during logout. The newer login was kept.');
    }
    const vault = await credentialVault(metadata.data);
    await vault.remove();
    await rm(credentialPath()).catch(() => {
      throw credentialStorageError();
    });
  });
