const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,99}$/;

export const writeDebug = ({ debug, message }: { debug: boolean; message: string }) => {
  if (debug) {
    process.stderr.write(`rdc debug: ${message}\n`);
  }
};

export const requestApi = async ({ url, init, debug }: { url: string; init: RequestInit; debug: boolean }) => {
  const method = init.method ?? 'GET';
  const path = new URL(url).pathname;
  const startedAt = performance.now();

  try {
    const response = await fetch(url, init);
    const durationMs = Math.round(performance.now() - startedAt);

    writeDebug({ debug, message: `${method} ${path} -> ${response.status} (${durationMs} ms)` });

    return response;
  } catch (error) {
    const durationMs = Math.round(performance.now() - startedAt);

    writeDebug({ debug, message: `${method} ${path} -> no response (${durationMs} ms)` });

    throw error;
  }
};

export const readErrorCode = async (response: Response) => {
  const body: unknown = await response.json().catch(() => null);
  const isObject = typeof body === 'object' && body !== null;
  const message: unknown = isObject ? Reflect.get(body, 'message') : null;
  const isErrorCode = typeof message === 'string' && ERROR_CODE_PATTERN.test(message);

  if (!isErrorCode) {
    return null;
  }

  return message;
};
