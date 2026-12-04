import { runRuntimeCommand } from './runtime-process.js';
import { fetchSecrets } from './secret-download.js';

export const runtimeSecrets = async ({
  command,
  ...options
}: Parameters<typeof fetchSecrets>[0] & { command: string[] }) => {
  const [executable, ...arguments_] = command;
  if (!executable) {
    throw new Error('Specify a command after --, for example: rdc secret runtime -- npm run dev');
  }

  const secrets = await fetchSecrets(options);
  return runRuntimeCommand({ command: [executable, ...arguments_], secrets, signal: options.signal });
};
