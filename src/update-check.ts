import { z } from 'zod';
import { DEFAULT_API_URL } from './api-endpoint.js';
import { detectInstaller, installCommand, runInstaller } from './update-install.js';
import { readUpdateState, type UpdateState, writeUpdateState } from './update-state.js';
import { isOlderVersion, PACKAGE_NAME, releaseVersionPattern } from './update-version.js';
import { cliVersion, userAgent } from './user-agent.js';

const CHECK_INTERVAL_MILLISECONDS = 24 * 60 * 60 * 1000;
const BACKGROUND_TIMEOUT_MILLISECONDS = 1500;

const versionSchema = z.object({
  latestVersion: z.string().regex(releaseVersionPattern),
  minimumVersion: z.string().regex(releaseVersionPattern).nullable(),
});

// These print a script or run the update itself.
const silentCommands = new Set(['update', 'completion']);
// Their output or child process owns the terminal.
const promptFreeCommands = new Set(['run', 'runtime', 'download']);

export class UpdateInstalled extends Error {}

export const requestCliVersion = async ({
  signal,
  timeoutMilliseconds,
}: {
  signal: AbortSignal;
  timeoutMilliseconds: number;
}) => {
  const response = await fetch(`${DEFAULT_API_URL}/v1/cli/version`, {
    headers: { 'User-Agent': userAgent },
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMilliseconds)]),
    redirect: 'error',
  });

  if (!response.ok) {
    throw new Error(`Unable to check for updates (HTTP ${response.status}).`);
  }

  return versionSchema.parse(await response.json());
};

const isElapsed = ({ since, now }: { since: string | null; now: number }) =>
  since === null || now - Date.parse(since) >= CHECK_INTERVAL_MILLISECONDS;

export const installRelease = async ({ version, signal }: { version: string; signal: AbortSignal }) => {
  const installer = await detectInstaller({ signal });

  if (!installer) {
    const manual = installCommand({ installer: 'npm', version });
    console.error(
      `Unable to tell how rdc was installed. Update it with your package manager, for example: ${manual.command} ${manual.args.join(' ')}`,
    );

    return false;
  }

  const { command, args } = installCommand({ installer, version });
  console.error(`Running ${command} ${args.join(' ')}`);
  const exitCode = await runInstaller({ installer, version, signal });

  if (exitCode !== 0) {
    console.error(`The update did not finish (exit code ${exitCode}). Run the command above yourself to retry.`);

    return false;
  }

  console.error(`Updated ${PACKAGE_NAME} to ${version}.`);

  return true;
};

export const createUpdateCheck = ({
  signal,
  isOutputTerminal,
  isInputTerminal,
  environment,
}: {
  signal: AbortSignal;
  isOutputTerminal: boolean;
  isInputTerminal: boolean;
  environment: NodeJS.ProcessEnv;
}) => {
  const isDisabled = Boolean(environment.RDC_NO_UPDATE_CHECK) || Boolean(environment.CI);
  const isEnabled = isOutputTerminal && !isDisabled;
  const pending: { refresh: Promise<void> | null } = { refresh: null };

  const refresh = async ({ previous }: { previous: UpdateState | null }) => {
    const version = await requestCliVersion({ signal, timeoutMilliseconds: BACKGROUND_TIMEOUT_MILLISECONDS });
    const isSameRelease = previous?.latestVersion === version.latestVersion;

    await writeUpdateState({
      ...version,
      checkedAt: new Date().toISOString(),
      notifiedAt: isSameRelease ? previous.notifiedAt : null,
    });
  };

  const readDueNotice = async ({ now }: { now: number }) => {
    const state = await readUpdateState();
    const isCheckDue = isElapsed({ since: state?.checkedAt ?? null, now });
    const isUpdateAvailable = state !== null && isOlderVersion({ current: cliVersion, target: state.latestVersion });
    const isUnsupported =
      state !== null &&
      state.minimumVersion !== null &&
      isOlderVersion({ current: cliVersion, target: state.minimumVersion });
    const isNoticeDue = isUpdateAvailable && (isUnsupported || isElapsed({ since: state.notifiedAt, now }));
    const notified = state && isNoticeDue ? { ...state, notifiedAt: new Date(now).toISOString() } : state;

    if (isCheckDue) {
      // A failed check never affects the command; the next run tries again.
      pending.refresh = refresh({ previous: notified }).catch(() => undefined);
    }

    if (!state || !isNoticeDue) {
      return null;
    }

    if (!isCheckDue && notified) {
      await writeUpdateState(notified);
    }

    return { latestVersion: state.latestVersion, isUnsupported };
  };

  // Throws UpdateInstalled after installing so the outdated copy does not go on to run the command.
  const announce = async ({ commandName }: { commandName: string }) => {
    if (!isEnabled || silentCommands.has(commandName)) {
      return;
    }

    const notice = await readDueNotice({ now: Date.now() }).catch(() => null);

    if (!notice) {
      return;
    }

    console.error(
      notice.isUnsupported
        ? `rdc ${cliVersion} is no longer supported. Run rdc update to install ${notice.latestVersion}.`
        : `Update available: rdc ${cliVersion} -> ${notice.latestVersion}. Run rdc update to install it.`,
    );

    if (!isInputTerminal || promptFreeCommands.has(commandName)) {
      return;
    }

    const { confirm } = await import('@inquirer/prompts');
    const isAccepted = await confirm({ message: 'Update now?', default: false }, { signal, output: process.stderr });

    if (!isAccepted) {
      return;
    }

    const isInstalled = await installRelease({ version: notice.latestVersion, signal });

    if (isInstalled) {
      throw new UpdateInstalled('Run your command again to use the new version.');
    }
  };

  const settle = async () => {
    await pending.refresh;
  };

  return { announce, settle };
};
