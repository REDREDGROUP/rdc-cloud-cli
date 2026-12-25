import { createReadStream } from 'node:fs';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';

const UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,100}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const selectRequest = (url: URL) => {
  if (url.protocol === 'https:') {
    return requestHttps;
  }

  // Plain HTTP is for a server on this machine only, such as a test double.
  const isLoopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);

  if (isLoopback) {
    return requestHttp;
  }

  throw new Error('Invalid upload address from the API. Update the CLI or try again.');
};

/**
 * Sends the archive to the address the API issued. The address is single-use and carries its own authorization,
 * so no token is sent and it is never printed.
 */
export const uploadArchive = ({
  url,
  headers,
  path,
  sizeBytes,
  onProgress,
  signal,
}: {
  url: string;
  headers: Record<string, string>;
  path: string;
  sizeBytes: number;
  onProgress: (loaded: number) => void;
  signal: AbortSignal;
}) => {
  const target = new URL(url);
  const send = selectRequest(target);
  const requestHeaders: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    if (HEADER_NAME_PATTERN.test(name) && typeof value === 'string') {
      requestHeaders[name] = value;
    }
  }

  requestHeaders['Content-Length'] = String(sizeBytes);

  return new Promise<void>((resolve, reject) => {
    const outgoing = send(
      target,
      { method: 'PUT', headers: requestHeaders, signal, timeout: UPLOAD_TIMEOUT_MS },
      (response) => {
        response.resume();
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          const isStored = status >= 200 && status < 300;

          if (isStored) {
            resolve();
            return;
          }

          reject(new Error(`Upload failed (HTTP ${status}). Run the deploy again.`));
        });
      },
    );
    const file = createReadStream(path);
    let loaded = 0;

    file.on('data', (chunk) => {
      loaded += chunk.length;
      onProgress(loaded);
    });
    file.on('error', () => {
      outgoing.destroy();
      reject(new Error('Unable to read the packed source.'));
    });
    outgoing.on('timeout', () => {
      outgoing.destroy(new Error('timeout'));
    });
    outgoing.on('error', () => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }

      reject(new Error('Upload failed. Check the network connection and run the deploy again.'));
    });
    file.pipe(outgoing);
  });
};
