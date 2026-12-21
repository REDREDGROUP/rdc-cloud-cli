import { ensureProjectFileTrusted } from './project-file-trust.js';
import { readSecretConfiguration } from './secret-configuration.js';

/** Selection commands may inherit from; an rdc.yaml selection is confirmed once before its first use. */
export const readActiveSelection = async ({ endpoint, signal }: { endpoint: string; signal: AbortSignal }) => {
  const configuration = await readSecretConfiguration();

  if (!configuration) {
    return null;
  }

  if (configuration.source === 'file') {
    await ensureProjectFileTrusted({ selection: configuration, signal });

    return configuration;
  }

  if (configuration.apiUrl !== endpoint) {
    throw new Error('Envault configuration belongs to another API. Run rdc secret configure.');
  }

  return configuration;
};
