import { parseEnv } from 'node:util';
import { z } from 'zod';
import { requestApproval } from './secret-approval.js';
import { EnvaultApprovalRequiredError, secretClient } from './secret-client.js';
import { readSecretConfiguration } from './secret-configuration.js';
import { writeSecretFile } from './secret-file.js';

const responseSchema = z.object({ secrets: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()) });
export const formatSecrets = ({ secrets, format }: { secrets: Record<string, string>; format: 'dotenv' | 'json' }) => {
  if (format === 'json') {
    return `${JSON.stringify(secrets, null, 2)}\n`;
  }

  const lines = Object.entries(secrets)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => {
      for (const quote of ["'", '"', '`']) {
        if (value.includes(quote)) {
          continue;
        }

        const line = `${key}=${quote}${value}${quote}\n`;
        if (parseEnv(line)[key] === value) {
          return line;
        }
      }

      throw new Error('A value cannot be represented losslessly as dotenv. Use --format json.');
    });
  return lines.join('');
};
export const downloadSecrets = async ({
  apiUrl,
  debug,
  workspace,
  scope,
  group,
  environment,
  format = 'dotenv',
  output,
  stdout,
  force,
  signal,
}: {
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  scope?: string;
  group?: string;
  environment?: string;
  format?: string;
  output?: string;
  stdout?: boolean;
  force?: boolean;
  signal: AbortSignal;
}) => {
  if (format !== 'dotenv' && format !== 'json') {
    throw new Error('Use --format dotenv or json.');
  }

  if (stdout && (output || force)) {
    throw new Error('--stdout cannot be combined with --output or --force.');
  }

  const secrets = await fetchSecrets({ apiUrl, debug, workspace, scope, group, environment, signal });
  const data = formatSecrets({ secrets, format });
  if (stdout) {
    process.stdout.write(data);
    return;
  }

  const path = output ?? (format === 'json' ? 'secrets.json' : '.env');
  await writeSecretFile({ path, data, force, signal });
  console.error('Secrets downloaded. Keep the output out of version control.');
};

export const fetchSecrets = async ({
  apiUrl,
  debug,
  workspace,
  scope,
  group,
  environment,
  signal,
}: {
  apiUrl?: string;
  debug?: boolean;
  workspace?: string;
  scope?: string;
  group?: string;
  environment?: string;
  signal: AbortSignal;
}) => {
  const configuration = await readSecretConfiguration();
  const client = await secretClient({ apiUrl, debug: debug === true, signal });
  if (configuration && configuration.apiUrl !== client.endpoint) {
    throw new Error('Envault configuration belongs to another API. Run rdc secret configure.');
  }

  const workspaceId = workspace ?? configuration?.workspace;
  if (!workspaceId || !z.uuid().safeParse(workspaceId).success) {
    throw new Error('Run rdc secret configure or specify --workspace <uuid>.');
  }

  const inheritGroup = (!scope || scope === 'application') && (!workspace || workspace === configuration?.workspace);
  const selectedGroup = group ?? (inheritGroup ? configuration?.group : undefined);
  const inheritEnvironment = inheritGroup && (!group || group === configuration?.group);
  const selectedEnvironment = environment ?? (inheritEnvironment ? configuration?.environment : undefined);
  const selectedScope = scope ?? 'application';
  if (selectedScope !== 'application') {
    throw new Error('Only Application environments can be downloaded. Use --scope application.');
  }

  if (!selectedGroup || !selectedEnvironment) {
    throw new Error('Specify both --group and --environment.');
  }

  const query = new URLSearchParams({ scope: selectedScope, group: selectedGroup, environment: selectedEnvironment });
  const download = (headers: Record<string, string>) =>
    client.request({
      path: `/v1/workspaces/${workspaceId}/envault/secrets/download?${query}`,
      method: 'POST',
      schema: responseSchema,
      headers,
    });

  try {
    const result = await download({});
    signal.throwIfAborted();
    return result.secrets;
  } catch (error) {
    if (!(error instanceof EnvaultApprovalRequiredError)) {
      throw error;
    }
  }

  if (client.isServiceAccount) {
    throw new Error(
      `${selectedGroup}/${selectedEnvironment} has protection rules. Service account tokens cannot request user approval; use a token issued with protection bypass for CI on an environment that allows it.`,
    );
  }

  const approvalCode = await requestApproval({
    client,
    workspaceId,
    group: selectedGroup,
    environment: selectedEnvironment,
    signal,
  });
  const result = await download({ 'x-rdc-envault-approval': approvalCode });
  signal.throwIfAborted();
  return result.secrets;
};
