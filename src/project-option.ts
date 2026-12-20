import { z } from 'zod';

export const assertProjectUuid = ({ project }: { project: string }) => {
  const isUuid = z.uuid().safeParse(project).success;

  if (!isUuid) {
    throw new Error('Specify --project <project-uuid>, not a project slug.');
  }
};
