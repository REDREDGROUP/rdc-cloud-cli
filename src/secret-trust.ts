import { confirmOrThrow } from './confirmation.js';
import { isProjectFileTrusted, trustProjectFile } from './project-file-trust.js';
import { readSecretConfiguration } from './secret-configuration.js';
import { formatSelectionTable } from './secret-status.js';

export const trustSecretFile = async ({ yes, signal }: { yes: boolean; signal: AbortSignal }) => {
  const configuration = await readSecretConfiguration();

  if (configuration?.source !== 'file') {
    throw new Error('No rdc.yaml selection applies to this directory. Nothing to trust.');
  }

  console.error(formatSelectionTable({ ...configuration, scope: configuration.path }));

  if (await isProjectFileTrusted(configuration)) {
    console.error('\nAlready trusted.');
    return;
  }

  if (!yes) {
    await confirmOrThrow({
      message: 'Use this selection for secret commands in this directory?',
      nonInteractiveError: 'Review the selection above, then pass --yes to trust it without a prompt.',
      cancelledError: 'Not trusted.',
      signal,
    });
  }

  await trustProjectFile({ selection: configuration, signal });

  console.error(`\nTrusted ${configuration.path}. You are asked again when its selection changes.`);
};
