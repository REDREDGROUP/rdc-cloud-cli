import { once } from 'node:events';
import { connect, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect as connectTls } from 'node:tls';
import { writeDebug } from './api-request.js';
import type { DatabaseKind } from './database-api.js';

const ATTEMPT_TIMEOUT_MS = 5000;
const ATTEMPT_INTERVAL_MS = 1000;
// Length 8 and the SSLRequest code of the PostgreSQL protocol.
const POSTGRES_TLS_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
const CERTIFICATE_ERROR_PATTERN = /CERT|SELF_SIGNED|ISSUER|SIGNATURE/;

const readErrorCode = (error: unknown) => {
  const code: unknown = error instanceof Error ? Reflect.get(error, 'code') : null;

  return typeof code === 'string' ? code : 'NO_RESPONSE';
};

const startPostgresTls = async ({ socket, signal }: { socket: Socket; signal: AbortSignal }) => {
  socket.write(POSTGRES_TLS_REQUEST);

  const [answer]: unknown[] = await once(socket, 'data', { signal });
  const isAccepted = Buffer.isBuffer(answer) && answer.toString('latin1') === 'S';

  if (!isAccepted) {
    throw new Error('The database did not accept TLS.');
  }
};

// A refused address is disconnected only after the TLS hello names the database, so a TCP connection proves nothing.
const connectOnce = async ({
  kind,
  hostname,
  port,
  signal,
}: {
  kind: DatabaseKind;
  hostname: string;
  port: number;
  signal: AbortSignal;
}) => {
  const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)]);
  const socket = connect({ host: hostname, port });
  // A socket that closes early would otherwise leave the next wait pending until the attempt times out.
  const closed = once(socket, 'close', { signal: attemptSignal }).then(() => {
    throw new Error('The connection was closed.');
  });
  const handshake = async () => {
    // Node.js 24 crashes when a socket is wrapped in TLS before it connects and is destroyed later.
    await once(socket, 'connect', { signal: attemptSignal });

    if (kind === 'rdb') {
      await startPostgresTls({ socket, signal: attemptSignal });
    }

    const secureSocket = connectTls({ socket, servername: hostname });
    secureSocket.on('error', () => undefined);
    await once(secureSocket, 'secureConnect', { signal: attemptSignal });
    secureSocket.destroy();
  };

  socket.on('error', () => undefined);

  try {
    await Promise.race([handshake(), closed]);
  } finally {
    socket.destroy();
  }
};

export const waitUntilReachable = async ({
  kind,
  hostname,
  port,
  timeoutMs,
  onWait,
  debug,
  signal,
}: {
  kind: DatabaseKind;
  hostname: string;
  port: number;
  timeoutMs: number;
  onWait: (elapsedSeconds: number) => void;
  debug: boolean;
  signal: AbortSignal;
}) => {
  const startedAt = Date.now();

  while (true) {
    onWait(Math.round((Date.now() - startedAt) / 1000));

    try {
      await connectOnce({ kind, hostname, port, signal });

      return true;
    } catch (error) {
      signal.throwIfAborted();
      const code = readErrorCode(error);
      writeDebug({ debug, message: `connect ${hostname}:${port} -> ${code}` });

      if (CERTIFICATE_ERROR_PATTERN.test(code)) {
        throw new Error(`The certificate of ${hostname} could not be verified (${code}).`);
      }
    }

    const hasTimedOut = Date.now() + ATTEMPT_INTERVAL_MS - startedAt > timeoutMs;

    if (hasTimedOut) {
      return false;
    }

    await sleep(ATTEMPT_INTERVAL_MS, undefined, { signal });
  }
};
