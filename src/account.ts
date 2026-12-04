import { z } from 'zod';
import { clearCredentials } from './config.js';
import { requestCredentials, SERVICE_ACCOUNT_TOKEN_UNSUPPORTED } from './request-credentials.js';
import { userAgent } from './user-agent.js';

const profileSchema = z.object({ id: z.string(), email: z.string().nullable(), name: z.string().nullable() });
export const accountCommand = async ({
  command,
  apiUrl,
  signal,
}: {
  command: 'whoami' | 'logout';
  apiUrl?: string;
  signal: AbortSignal;
}) => {
  const credentials = await requestCredentials(apiUrl);
  if (credentials.isServiceAccount) {
    throw new Error(`${SERVICE_ACCOUNT_TOKEN_UNSUPPORTED} Revoke service account tokens in Console.`);
  }

  const endpoint = credentials.endpoint;

  const path = command === 'whoami' ? 'profile' : 'logout';
  const method = command === 'whoami' ? 'GET' : 'POST';

  const response = await fetch(`${endpoint}/v1/auth/${path}`, {
    method,
    headers: { 'User-Agent': userAgent, Authorization: `Bearer ${credentials.token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    redirect: 'error',
  });

  if (command === 'logout' && (response.ok || response.status === 401)) {
    if (!credentials.saved) {
      console.log(
        'RDC_TOKEN is revoked or already inactive. Unset RDC_TOKEN in your environment; saved login unchanged.',
      );
      return;
    }

    await clearCredentials(credentials.saved);

    console.log('Logged out.');

    return;
  }

  if (!response.ok) {
    throw new Error(`Request failed (HTTP ${response.status}). Your login may have expired or been revoked.`);
  }

  const profile = profileSchema.parse(await response.json());
  console.log(profile.email ?? profile.name ?? profile.id);
};
