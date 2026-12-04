import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import open from 'open';
import { z } from 'zod';
import { normalizeApiUrl, readCredentials, saveCredentials } from './config.js';
import { userAgent } from './user-agent.js';

const authorizationSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().regex(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/),
  verification_uri: z.string().url(),
  verification_uri_complete: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().optional(),
});
const tokenSchema = z.object({
  access_token: z.string().regex(/^rdc_[A-Za-z0-9_-]{43}$/),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive(),
});
const errorSchema = z.object({ error: z.string() });

export const login = async ({
  apiUrl,
  noBrowser,
  deviceName,
  signal,
}: {
  apiUrl: string;
  noBrowser: boolean;
  deviceName?: string;
  signal: AbortSignal;
}) => {
  if (process.env.RDC_TOKEN !== undefined) {
    throw new Error(
      'RDC_TOKEN is set. Unset it before running rdc login; no browser login is needed to use this token.',
    );
  }

  if (await readCredentials()) {
    throw new Error('A login is already saved. Run rdc logout before logging in again.');
  }

  const endpoint = normalizeApiUrl(apiUrl);
  const device = deviceName ?? hostname();

  const response = await fetch(`${endpoint}/v1/auth/device/authorize`, {
    method: 'POST',
    headers: { 'User-Agent': userAgent },
    body: new URLSearchParams({ client_id: 'rdc-cli', name: device }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    redirect: 'error',
  });

  if (!response.ok) {
    throw new Error(`Unable to start login (HTTP ${response.status}).`);
  }

  const authorization = authorizationSchema.parse(await response.json());
  const browserUrl = normalizeApiUrl(authorization.verification_uri);
  const completeUrl = new URL(authorization.verification_uri_complete);

  if (
    completeUrl.username ||
    completeUrl.password ||
    completeUrl.hash ||
    completeUrl.searchParams.get('user_code') !== authorization.user_code ||
    completeUrl.origin !== new URL(browserUrl).origin ||
    completeUrl.pathname !== new URL(browserUrl).pathname
  ) {
    throw new Error('Invalid verification URL returned by the API.');
  }

  console.log(`Open ${browserUrl} and enter code: ${authorization.user_code}`);
  console.log('Approve only if the browser shows the same code.');

  if (!noBrowser) {
    try {
      await open(completeUrl.href, { wait: false });
    } catch {
      console.log('Unable to open your browser. Open the URL above manually.');
    }
  }

  let interval = authorization.interval ?? 5;
  const deadline = Date.now() + authorization.expires_in * 1000;

  while (Date.now() < deadline) {
    await sleep(interval * 1000, undefined, { signal });

    if (Date.now() >= deadline) {
      break;
    }

    let tokenResponse: Response;

    try {
      tokenResponse = await fetch(`${endpoint}/v1/auth/token`, {
        method: 'POST',
        headers: { 'User-Agent': userAgent },
        body: new URLSearchParams({
          client_id: 'rdc-cli',
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: authorization.device_code,
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        redirect: 'error',
      });
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }

      if (error instanceof Error && error.name === 'TimeoutError') {
        interval *= 2;
        continue;
      }

      throw new Error('Connection interrupted. Start login again.');
    }

    const body: unknown = await tokenResponse.json();

    if (tokenResponse.ok) {
      const token = tokenSchema.parse(body);

      try {
        await saveCredentials({
          apiUrl: endpoint,
          token: token.access_token,
          expiresAt: new Date(Date.now() + token.expires_in * 1000).toISOString(),
        });
      } catch (error) {
        const revocation = await fetch(`${endpoint}/v1/auth/logout`, {
          method: 'POST',
          headers: { 'User-Agent': userAgent, Authorization: `Bearer ${token.access_token}` },
          signal: AbortSignal.timeout(15000),
          redirect: 'error',
        }).catch(() => null);

        if (!revocation || (!revocation.ok && revocation.status !== 401)) {
          throw new Error(
            'Unable to save credentials or confirm token revocation. Review the device token in Console.',
          );
        }

        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
          throw new Error('Another login was saved first. This login token was revoked; the saved login is unchanged.');
        }

        throw new Error(
          'Unable to save credentials. The new login token was revoked. Unlock your OS vault (Linux: Secret Service) and check configuration permissions.',
        );
      }

      console.log(`Logged in. Device: ${device}`);

      return;
    }

    const failure = errorSchema.safeParse(body);

    if (failure.success && failure.data.error === 'authorization_pending') {
      continue;
    }

    if (failure.success && failure.data.error === 'slow_down') {
      interval += 5;
      continue;
    }

    if (failure.success && failure.data.error === 'access_denied') {
      throw new Error('Login was denied.');
    }

    if (failure.success && failure.data.error === 'expired_token') {
      break;
    }

    throw new Error(`Login failed (HTTP ${tokenResponse.status}). Start login again.`);
  }

  throw new Error('Login request expired. Run rdc login again.');
};
