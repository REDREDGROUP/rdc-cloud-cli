import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { ensureConfigDirectory, getConfigDirectory } from './config-directory.js';
import { releaseVersionPattern } from './update-version.js';

const updateStateSchema = z.object({
  checkedAt: z.iso.datetime(),
  latestVersion: z.string().regex(releaseVersionPattern),
  minimumVersion: z.string().regex(releaseVersionPattern).nullable(),
  notifiedAt: z.iso.datetime().nullable(),
});

export type UpdateState = z.infer<typeof updateStateSchema>;

const updateStatePath = () => join(getConfigDirectory(), 'update-check.json');

export const readUpdateState = async () => {
  try {
    const contents = await readFile(updateStatePath(), 'utf8');
    const state = updateStateSchema.safeParse(JSON.parse(contents));

    return state.success ? state.data : null;
  } catch {
    return null;
  }
};

export const writeUpdateState = async (state: UpdateState) => {
  const directory = await ensureConfigDirectory();
  const temporary = join(directory, `.update-check-${randomUUID()}.tmp`);

  try {
    await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, updateStatePath());
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
};
