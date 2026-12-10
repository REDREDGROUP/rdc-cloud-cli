import { z } from 'zod';
import { readSecretConfiguration } from './secret-configuration.js';

export type SecretScope = 'application' | 'shared' | 'workspace-defaults';

const scopeSchema = z.enum(['application', 'shared', 'workspace-defaults']);

/** Workspace and query for the list and set routes; application targets default to the directory selection. */
export const resolveSecretTarget = async ({
  endpoint,
  workspace,
  scope,
  group,
  environment,
}: {
  endpoint: string;
  workspace?: string;
  scope?: string;
  group?: string;
  environment?: string;
}) => {
  const parsedScope = scopeSchema.safeParse(scope ?? 'application');
  if (!parsedScope.success) {
    throw new Error('Use --scope application, shared or workspace-defaults.');
  }

  const configuration = await readSecretConfiguration();
  if (configuration && configuration.apiUrl !== endpoint) {
    throw new Error('Envault configuration belongs to another API. Run rdc secret configure.');
  }

  const workspaceId = workspace ?? configuration?.workspace;
  if (!workspaceId || !z.uuid().safeParse(workspaceId).success) {
    throw new Error('Run rdc secret configure or specify --workspace <uuid>.');
  }

  const selectedScope = parsedScope.data;
  if (selectedScope === 'workspace-defaults') {
    const hasEnvironmentTarget = group !== undefined || environment !== undefined;
    if (hasEnvironmentTarget) {
      throw new Error('Workspace defaults have no group or environment. Remove --group and --environment.');
    }

    return { workspaceId, query: new URLSearchParams({ scope: selectedScope }), label: 'workspace defaults' };
  }

  const isConfiguredWorkspace = !workspace || workspace === configuration?.workspace;
  const inheritGroup = selectedScope === 'application' && isConfiguredWorkspace;
  const selectedGroup = group ?? (inheritGroup ? configuration?.group : undefined);
  const inheritEnvironment = inheritGroup && (!group || group === configuration?.group);
  const selectedEnvironment = environment ?? (inheritEnvironment ? configuration?.environment : undefined);
  if (!selectedGroup || !selectedEnvironment) {
    throw new Error('Specify both --group and --environment.');
  }

  const query = new URLSearchParams({ scope: selectedScope, group: selectedGroup, environment: selectedEnvironment });

  return { workspaceId, query, label: `${selectedGroup}/${selectedEnvironment}` };
};
