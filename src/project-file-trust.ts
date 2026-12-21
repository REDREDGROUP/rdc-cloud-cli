import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ensureConfigDirectory, getConfigDirectory } from './config-directory.js';
import { confirmOrThrow } from './confirmation.js';
import type { ProjectSelection } from './project-file.js';
import { writeSecretFile } from './secret-file.js';

type ProjectFileSelection = ProjectSelection & { path: string };

const trustSchema = z.object({ path: z.string().min(1), digest: z.string().length(64) });

const getTrustPath = (path: string) => {
  const pathHash = createHash('sha256').update(path).digest('hex');

  return join(getConfigDirectory(), 'trusted', `${pathHash}.json`);
};

const digestSelection = ({ workspace, group, environment }: ProjectSelection) =>
  createHash('sha256')
    .update(JSON.stringify([workspace, group, environment]))
    .digest('hex');

export const isProjectFileTrusted = async (selection: ProjectFileSelection) => {
  try {
    const contents = await readFile(getTrustPath(selection.path), 'utf8');
    const trust = trustSchema.parse(JSON.parse(contents));
    const isTrusted = trust.path === selection.path && trust.digest === digestSelection(selection);

    return isTrusted;
  } catch {
    return false;
  }
};

export const trustProjectFile = async ({
  selection,
  signal,
}: {
  selection: ProjectFileSelection;
  signal: AbortSignal;
}) => {
  const root = await ensureConfigDirectory();
  const trusted = join(root, 'trusted');

  await mkdir(trusted, { recursive: true, mode: 0o700 });

  await chmod(trusted, 0o700);

  await writeSecretFile({
    path: getTrustPath(selection.path),
    data: `${JSON.stringify({ path: selection.path, digest: digestSelection(selection) }, null, 2)}\n`,
    force: true,
    signal,
  });
};

export const ensureProjectFileTrusted = async ({
  selection,
  signal,
}: {
  selection: ProjectFileSelection;
  signal: AbortSignal;
}) => {
  const isTrusted = await isProjectFileTrusted(selection);

  if (isTrusted) {
    return;
  }

  await confirmOrThrow({
    message: `Use ${selection.group}/${selection.environment} in workspace ${selection.workspace} from ${selection.path}?`,
    nonInteractiveError: `${selection.path} is new or changed. Review it, then run rdc init (with --yes when there is no terminal).`,
    cancelledError: `${selection.path} was not trusted. Nothing was read or changed.`,
    signal,
  });

  await trustProjectFile({ selection, signal });
};
