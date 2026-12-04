import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { getConfigDirectory } from './config-directory.js';
import { type CredentialMetadata, credentialVaultError } from './credential-record.js';

export const credentialVault = async (metadata: CredentialMetadata) => {
  try {
    const directory = await realpath(getConfigDirectory());
    const scope = createHash('sha256')
      .update(JSON.stringify([directory, metadata.apiUrl]))
      .digest('hex');
    const { AsyncEntry } = await import('@napi-rs/keyring');
    const entry = new AsyncEntry(`com.redredgroup.rdc.cli.${scope}`, metadata.credentialId, {
      linux: { store: 'secret-service' },
    });
    const read = async () => {
      try {
        const value = await entry.getPassword();
        return value;
      } catch {
        throw credentialVaultError();
      }
    };
    const write = async (value: string) => {
      try {
        await entry.setPassword(value);
      } catch {
        throw credentialVaultError();
      }
    };
    const remove = async () => {
      try {
        await entry.deleteCredential();
      } catch {
        throw credentialVaultError();
      }
    };
    return { read, write, remove };
  } catch {
    throw credentialVaultError();
  }
};
