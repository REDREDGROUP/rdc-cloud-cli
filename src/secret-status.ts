import { isProjectFileTrusted } from './project-file-trust.js';
import { readSecretConfiguration } from './secret-configuration.js';

export const formatSelectionTable = ({
  workspace,
  group,
  environment,
  scope,
}: {
  workspace: string;
  group: string;
  environment: string;
  scope: string;
}) => {
  const rows = [
    { name: 'NAME', value: 'VALUE', scope: 'SCOPE' },
    { name: 'workspace', value: workspace, scope },
    { name: 'group', value: group, scope },
    { name: 'environment', value: environment, scope },
  ];
  const nameWidth = Math.max(...rows.map((row) => row.name.length));
  const valueWidth = Math.max(...rows.map((row) => row.value.length));

  return rows.map((row) => `${row.name.padEnd(nameWidth)}  ${row.value.padEnd(valueWidth)}  ${row.scope}`).join('\n');
};

export const showSecretStatus = async ({ json }: { json: boolean }) => {
  const configuration = await readSecretConfiguration();

  if (!configuration) {
    throw new Error('No Envault selection for this directory or its parents. Run rdc secret configure.');
  }

  const isFile = configuration.source === 'file';
  const isTrusted = !isFile || (await isProjectFileTrusted(configuration));

  if (json) {
    process.stdout.write(`${JSON.stringify({ ...configuration, trusted: isTrusted }, null, 2)}\n`);
    return;
  }

  const scope = isFile ? configuration.path : configuration.directory;

  process.stdout.write(`${formatSelectionTable({ ...configuration, scope })}\n`);

  if (!isTrusted) {
    console.error('\nNot trusted yet. Review the selection, then run rdc secret trust.');
  }
};
