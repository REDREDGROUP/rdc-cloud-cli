import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const PROJECT_FILE_NAME = 'rdc.yaml';

const MAX_PROJECT_FILE_BYTES = 64 * 1024;

const projectFileSchema = z.object({
  secret: z
    .object({
      workspace: z.uuid(),
      group: z.string().min(1),
      environment: z.string().min(1),
    })
    .optional(),
});
export type ProjectSelection = NonNullable<z.infer<typeof projectFileSchema>['secret']>;

const isMissingFile = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

const readProjectFile = async (path: string) => {
  try {
    const { size } = await stat(path);

    if (size > MAX_PROJECT_FILE_BYTES) {
      throw new Error('File is too large.');
    }

    return await readFile(path, 'utf8');
  } catch (error) {
    if (isMissingFile(error)) {
      return null;
    }

    throw new Error(`Unable to read ${path}. Check the file and its permissions.`);
  }
};

export const readProjectSelection = async (directory: string) => {
  const path = join(directory, PROJECT_FILE_NAME);
  const contents = await readProjectFile(path);

  if (contents === null) {
    return null;
  }

  const { parse } = await import('yaml');
  let selection: ProjectSelection | undefined;
  try {
    selection = projectFileSchema.parse(parse(contents) ?? {}).secret;
  } catch {
    throw new Error(`Invalid ${path}. Set secret.workspace (UUID), secret.group and secret.environment.`);
  }

  if (!selection) {
    return null;
  }

  return { path, ...selection };
};

export const writeProjectSelection = async ({
  directory,
  selection,
  signal,
}: {
  directory: string;
  selection: ProjectSelection;
  signal: AbortSignal;
}) => {
  const path = join(directory, PROJECT_FILE_NAME);
  const contents = await readProjectFile(path);
  const { parseDocument } = await import('yaml');
  const document = parseDocument(contents ?? '');

  if (document.errors.length > 0) {
    throw new Error(`Invalid ${path}. Fix or remove the file, then run rdc secret configure --file again.`);
  }

  document.setIn(['secret'], document.createNode(selection));

  try {
    await writeFile(path, document.toString(), { signal });
  } catch {
    signal.throwIfAborted();

    throw new Error(`Unable to write ${path}. Check the directory and file permissions.`);
  }

  return path;
};
