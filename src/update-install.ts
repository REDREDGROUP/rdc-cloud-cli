import { execFile, spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PACKAGE_NAME, releaseVersionPattern } from './update-version.js';

const installers = {
  npm: { command: 'npm', args: ['install', '--global'] },
  pnpm: { command: 'pnpm', args: ['add', '--global'] },
  yarn: { command: 'yarn', args: ['global', 'add'] },
  bun: { command: 'bun', args: ['add', '--global'] },
};

export type InstallerName = keyof typeof installers;

// npm, pnpm and yarn are .cmd files on Windows, which Node only starts through a shell. Every argument is fixed or a validated version.
const useShell = process.platform === 'win32';

const toPortablePath = (path: string) => path.replaceAll('\\', '/');

export const installCommand = ({ installer, version }: { installer: InstallerName; version: string }) => {
  if (!releaseVersionPattern.test(version)) {
    throw new Error('Unexpected version returned by the API.');
  }

  const { command, args } = installers[installer];

  return { command, args: [...args, `${PACKAGE_NAME}@${version}`] };
};

export const classifyInstallPath = ({
  packagePath,
  npmGlobalPackagePath,
}: {
  packagePath: string;
  npmGlobalPackagePath: string | null;
}): InstallerName | null => {
  const path = toPortablePath(packagePath);
  const isTemporaryRun = /\/(_npx|dlx)\//.test(path) || /\/bunx-[^/]+\//.test(path);

  if (isTemporaryRun) {
    return null;
  }

  if (path.includes('/.bun/install/global/')) {
    return 'bun';
  }

  if (path.includes('/pnpm/global/')) {
    return 'pnpm';
  }

  if (/\/yarn\/(data\/)?global\//i.test(path)) {
    return 'yarn';
  }

  if (npmGlobalPackagePath !== null && toPortablePath(npmGlobalPackagePath) === path) {
    return 'npm';
  }

  return null;
};

const readNpmGlobalPackagePath = async ({ signal }: { signal: AbortSignal }) => {
  try {
    const { stdout } = await promisify(execFile)('npm', ['root', '--global'], {
      signal,
      timeout: 10000,
      shell: useShell,
    });
    const packagePath = await realpath(join(stdout.trim(), ...PACKAGE_NAME.split('/')));

    return packagePath;
  } catch {
    return null;
  }
};

export const detectInstaller = async ({ signal }: { signal: AbortSignal }) => {
  const packagePath = await realpath(fileURLToPath(new URL('..', import.meta.url)));
  const installer = classifyInstallPath({ packagePath, npmGlobalPackagePath: null });

  if (installer) {
    return installer;
  }

  const npmGlobalPackagePath = await readNpmGlobalPackagePath({ signal });

  return classifyInstallPath({ packagePath, npmGlobalPackagePath });
};

export const runInstaller = ({
  installer,
  version,
  signal,
}: {
  installer: InstallerName;
  version: string;
  signal: AbortSignal;
}) => {
  const { command, args } = installCommand({ installer, version });

  return new Promise<number>((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', shell: useShell, signal });

    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
};
