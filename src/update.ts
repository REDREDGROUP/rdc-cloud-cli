import { installRelease, requestCliVersion } from './update-check.js';
import { isOlderVersion } from './update-version.js';
import { cliVersion } from './user-agent.js';

export const updateCommand = async ({ signal }: { signal: AbortSignal }) => {
  const { latestVersion } = await requestCliVersion({ signal, timeoutMilliseconds: 15000 });

  if (!isOlderVersion({ current: cliVersion, target: latestVersion })) {
    console.log(`rdc ${cliVersion} is up to date.`);

    return 0;
  }

  const isInstalled = await installRelease({ version: latestVersion, signal });

  return isInstalled ? 0 : 1;
};
