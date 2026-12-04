import { z } from 'zod';

export const tokenSchema = z
  .string()
  .length(47)
  .regex(/^rdc_[A-Za-z0-9_-]{43}$/);
/** RDC_TOKEN also accepts service account tokens (`rdcs_`) for secret download and runtime. */
export const environmentTokenSchema = z
  .string()
  .length(48)
  .regex(/^rdcs_[A-Za-z0-9_-]{43}$/)
  .or(tokenSchema);
export const credentialsSchema = z.object({
  apiUrl: z.string().url(),
  token: tokenSchema,
  expiresAt: z.string().datetime(),
});
export const credentialMetadataSchema = z
  .object({
    version: z.literal(1),
    storage: z.literal('os-keyring'),
    credentialId: z.uuid(),
    apiUrl: z.string().url(),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type Credentials = z.infer<typeof credentialsSchema>;
export type CredentialMetadata = z.infer<typeof credentialMetadataSchema>;

export const credentialStorageError = () =>
  new Error(
    'Unable to access RDC credential storage files. Check permissions on ~/.rdc and retry after other RDC commands finish.',
  );

export const loginExistsError = () =>
  Object.assign(new Error('A login is already saved. Run rdc logout before logging in again.'), { code: 'EEXIST' });

export const credentialMetadataError = () =>
  new Error(
    'Invalid or unsupported RDC credential storage metadata in ~/.rdc/credentials.json. Revoke the previous CLI session in Console, remove only this file, then run rdc login. Existing credentials were not changed.',
  );
export const credentialVaultError = () =>
  new Error(
    'Unable to access RDC credential storage in the OS vault. Unlock macOS Keychain or Windows Credential Manager; on Linux, start and unlock Secret Service. Then retry.',
  );
export const credentialMissingError = () =>
  new Error(
    'RDC credential storage metadata exists, but its OS vault entry is missing or invalid. Revoke the previous CLI session in Console, remove ~/.rdc/credentials.json, then run rdc login.',
  );
