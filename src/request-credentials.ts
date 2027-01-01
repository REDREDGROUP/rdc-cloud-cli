import { DEFAULT_API_URL, normalizeApiUrl } from './api-endpoint.js';
import { readCredentials } from './config.js';
import { environmentTokenSchema } from './credential-record.js';

const SERVICE_ACCOUNT_TOKEN_UNSUPPORTED =
  'Service account tokens in RDC_TOKEN can only be used with rdc ce, rdc ca deploy, rdc secret download, rdc secret run, and the allow and revoke commands of rdc rdb and rdc mdb.';

export const assertUserToken = ({ isServiceAccount, hint }: { isServiceAccount: boolean; hint: string | null }) => {
  if (!isServiceAccount) {
    return;
  }

  throw new Error(hint === null ? SERVICE_ACCOUNT_TOKEN_UNSUPPORTED : `${SERVICE_ACCOUNT_TOKEN_UNSUPPORTED} ${hint}`);
};

export const requestCredentials = async (apiUrl: string | undefined) => {
  const environmentToken = process.env.RDC_TOKEN;
  if (environmentToken !== undefined) {
    const parsed = environmentTokenSchema.safeParse(environmentToken);
    if (!parsed.success) {
      throw new Error('Invalid RDC_TOKEN. Supply a valid RDC access token or unset RDC_TOKEN to use rdc login.');
    }

    if (apiUrl !== undefined && normalizeApiUrl(apiUrl) !== DEFAULT_API_URL) {
      throw new Error('RDC_TOKEN can only be used with the default RDC API. Remove --api-url or unset RDC_TOKEN.');
    }

    const isServiceAccount = parsed.data.startsWith('rdcs_');
    return { endpoint: DEFAULT_API_URL, token: parsed.data, saved: undefined, isServiceAccount };
  }

  const credentials = await readCredentials();
  if (!credentials) {
    throw new Error('Not logged in. Run rdc login or set RDC_TOKEN.');
  }

  const endpoint = normalizeApiUrl(credentials.apiUrl);
  if (apiUrl && normalizeApiUrl(apiUrl) !== endpoint) {
    throw new Error('The API URL does not match the saved login.');
  }
  return { endpoint, token: credentials.token, saved: credentials, isServiceAccount: false };
};
