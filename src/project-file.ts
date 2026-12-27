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

const APP_DIRECTORY_PATTERN = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\\0]{1,1024}$/;

const projectAppEntrySchema = z.object({
  project: z.uuid(),
  directory: z.string().regex(APP_DIRECTORY_PATTERN).optional(),
});
const projectAppNameSchema = z.string().min(1).max(100);

const projectAppsSchema = z.object({
  cloud_app: z.record(projectAppNameSchema, projectAppEntrySchema).optional(),
});
export type ProjectApp = z.infer<typeof projectAppEntrySchema> & { name: string };

const isMissingFile = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

const readProjectFile = async (path: string) => {
  const file = await stat(path).catch((error: unknown) => {
    if (isMissingFile(error)) {
      return null;
    }

    throw new Error(`Unable to read ${path}. Check the file and its permissions.`);
  });

  if (file === null) {
    return null;
  }

  if (file.size > MAX_PROJECT_FILE_BYTES) {
    throw new Error(`${path} is too large. Keep it under 64 KB.`);
  }

  try {
    return await readFile(path, 'utf8');
  } catch {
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
  workspaceName,
  signal,
}: {
  directory: string;
  selection: ProjectSelection;
  workspaceName: string;
  signal: AbortSignal;
}) => {
  const path = join(directory, PROJECT_FILE_NAME);
  const contents = await readProjectFile(path);
  const { isMap, isScalar, parseDocument } = await import('yaml');
  const document = parseDocument(contents ?? '');

  if (document.errors.length > 0) {
    throw new Error(`Invalid ${path}. Fix or remove the file, then run rdc init again.`);
  }

  const section = document.createNode(selection);
  const workspace = isMap(section) ? section.get('workspace', true) : undefined;

  if (isScalar(workspace)) {
    workspace.comment = ` ${workspaceName.replace(/\p{Cc}+/gu, ' ')}`;
  }

  document.setIn(['secret'], section);

  try {
    await writeFile(path, document.toString(), { signal });
  } catch {
    signal.throwIfAborted();

    throw new Error(`Unable to write ${path}. Check the directory and file permissions.`);
  }

  return path;
};

export const readProjectApps = async (directory: string) => {
  const path = join(directory, PROJECT_FILE_NAME);
  const contents = await readProjectFile(path);

  if (contents === null) {
    return null;
  }

  const { parse } = await import('yaml');
  let file: z.infer<typeof projectAppsSchema>;
  try {
    file = projectAppsSchema.parse(parse(contents) ?? {});
  } catch {
    throw new Error(
      `Invalid ${path}. Under cloud_app, name each application and set its project (UUID); directory is a path inside the repository.`,
    );
  }

  const apps = Object.entries(file.cloud_app ?? {}).map(([name, entry]): ProjectApp => ({ name, ...entry }));

  if (apps.length === 0) {
    return null;
  }

  return { path, apps };
};

export const writeProjectApp = async ({
  directory,
  app,
  signal,
}: {
  directory: string;
  app: ProjectApp;
  signal: AbortSignal;
}) => {
  const path = join(directory, PROJECT_FILE_NAME);
  const contents = await readProjectFile(path);
  const { parseDocument } = await import('yaml');
  const document = parseDocument(contents ?? '');

  if (document.errors.length > 0) {
    throw new Error(`Invalid ${path}. Fix or remove the file, then run rdc ca init again.`);
  }

  const { name, ...entry } = app;

  document.setIn(['cloud_app', name], document.createNode(entry));

  try {
    await writeFile(path, document.toString(), { signal });
  } catch {
    signal.throwIfAborted();

    throw new Error(`Unable to write ${path}. Check the directory and file permissions.`);
  }

  return path;
};
