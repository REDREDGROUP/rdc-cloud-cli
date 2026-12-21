import { ensureProjectFileTrusted } from './project-file-trust.js';
import { readSecretConfiguration } from './secret-configuration.js';

export const readActiveSelection = async ({ endpoint, signal }: { endpoint: string; signal: AbortSignal }) => {
  const configuration = await readSecretConfiguration();

  if (!configuration) {
    return null;
  }

  if (configuration.source === 'file') {
    // A repository can name any workspace, so its selection is confirmed once before values are read.
    await ensureProjectFileTrusted({ selection: configuration, signal });

    return configuration;
  }

  if (configuration.apiUrl !== endpoint) {
    throw new Error('Envault configuration belongs to another API. Run rdc secret configure.');
  }

  return configuration;
};
