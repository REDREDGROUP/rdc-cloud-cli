import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
const MAX_FILES = 100_000;
// Used only outside a Git repository, where there is no ignore file to follow.
const SKIPPED_NAMES = new Set(['.git', 'node_modules']);
const SECRET_FILE_PATTERN = /^\.env(?:\..+)?$/;
const SECRET_FILE_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);

const runFile = promisify(execFile);

const isSecretFile = (name: string) => SECRET_FILE_PATTERN.test(name) && !SECRET_FILE_EXAMPLES.has(name);

const runGitList = async ({
  directory,
  scope,
  signal,
}: {
  directory: string;
  scope: string[];
  signal: AbortSignal;
}) => {
  const { stdout } = await runFile('git', ['-C', directory, 'ls-files', ...scope, '-z', '--', '.'], {
    signal,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });

  return stdout.split('\0').filter((file) => file !== '');
};

// Tracked files plus untracked files Git does not ignore: what a clone with the local changes would contain.
// An untracked environment file is left out even when no ignore rule covers it yet.
const listGitFiles = async ({ directory, signal }: { directory: string; signal: AbortSignal }) => {
  try {
    const tracked = await runGitList({ directory, scope: ['--cached'], signal });
    const untracked = await runGitList({ directory, scope: ['--others', '--exclude-standard'], signal });
    // Ignored directories are listed as one entry, so this stays small next to a dependency folder.
    const ignored = await runGitList({
      directory,
      scope: ['--others', '--ignored', '--exclude-standard', '--directory'],
      signal,
    });
    const trackedFiles = new Set(tracked);
    const isLeftOut = (file: string) => !file.endsWith('/') && isSecretFile(basename(file)) && !trackedFiles.has(file);
    const safeUntracked = untracked.filter((file) => !isSecretFile(basename(file)));
    const environmentFiles = [...untracked, ...ignored].filter(isLeftOut);

    return { files: [...new Set([...tracked, ...safeUntracked])], environmentFiles: [...new Set(environmentFiles)] };
  } catch {
    signal.throwIfAborted();

    return null;
  }
};

const walkFiles = async ({ directory }: { directory: string }) => {
  const files: string[] = [];
  const environmentFiles: string[] = [];
  const pending = [''];

  while (pending.length > 0) {
    const relative = pending.pop() ?? '';
    const entries = await readdir(join(directory, relative), { withFileTypes: true });

    for (const entry of entries) {
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`;

      if (isSecretFile(entry.name)) {
        environmentFiles.push(path);
        continue;
      }

      if (SKIPPED_NAMES.has(entry.name)) {
        continue;
      }

      if (entry.isDirectory()) {
        pending.push(path);
      } else {
        files.push(path);
      }

      if (files.length > MAX_FILES) {
        throw new Error(`Too many files to deploy (over ${MAX_FILES}). Deploy a smaller directory.`);
      }
    }
  }

  return { files, environmentFiles };
};

const listFiles = async ({ directory, signal }: { directory: string; signal: AbortSignal }) => {
  const tracked = await listGitFiles({ directory, signal });
  const listed = tracked ?? (await walkFiles({ directory }));
  const files: string[] = [];

  // Git lists files deleted from disk but not yet committed; those cannot be packed.
  for (const file of listed.files) {
    const entry = await lstat(join(directory, file)).catch(() => null);

    if (entry !== null && !entry.isDirectory()) {
      files.push(file);
    }
  }

  if (files.length > MAX_FILES) {
    throw new Error(`Too many files to deploy (over ${MAX_FILES}). Deploy a smaller directory.`);
  }

  return {
    files: files.toSorted(),
    environmentFiles: listed.environmentFiles.toSorted(),
    usesGitIgnore: tracked !== null,
  };
};

const hashFile = async (path: string) => {
  const hash = createHash('sha256');

  await pipeline(createReadStream(path), hash);

  return hash.digest('hex');
};

/** Packs the directory into a temporary gzip archive. The caller removes it with `remove` when done. */
export const createSourceArchive = async ({ directory, signal }: { directory: string; signal: AbortSignal }) => {
  const root = await stat(directory).catch(() => null);

  if (!root?.isDirectory()) {
    throw new Error(`${directory} is not a directory.`);
  }

  const { files, environmentFiles, usesGitIgnore } = await listFiles({ directory, signal });

  if (files.length === 0) {
    throw new Error(`No files to deploy in ${directory}.`);
  }

  const workspace = await mkdtemp(join(tmpdir(), 'rdc-deploy-'));
  const path = join(workspace, 'source.tar.gz');
  const remove = () => rm(workspace, { recursive: true, force: true });

  try {
    const { create } = await import('tar');

    await create({ gzip: true, file: path, cwd: directory, portable: true }, files);
    signal.throwIfAborted();

    const { size } = await stat(path);

    if (size > MAX_ARCHIVE_BYTES) {
      throw new Error(
        'The packed source is larger than 200 MB. Ignore build output and dependencies, then deploy again.',
      );
    }

    const sha256 = await hashFile(path);

    return { path, sizeBytes: size, sha256, fileCount: files.length, environmentFiles, usesGitIgnore, remove };
  } catch (error) {
    await remove();

    throw error;
  }
};
