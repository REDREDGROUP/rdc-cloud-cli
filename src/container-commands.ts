import type { Command } from 'commander';
import { registerDomainCommands } from './domain-commands.js';
import { waitTimeoutOption } from './wait-option.js';

type ContainerCommandOptions = {
  project: string;
  apiUrl?: string;
  imageTag?: string;
  json?: boolean;
  wait?: boolean;
  logs?: boolean;
  debug?: boolean;
  timeout: number;
};

const lifecycleDescriptions = {
  start: 'Start a stopped container',
  stop: 'Stop a container without deleting it',
  restart: 'Restart a container with its current configuration',
};

const runContainerCommand = async ({
  action,
  resourceId,
  command,
  signal,
}: {
  action: 'redeploy' | 'start' | 'stop' | 'restart';
  resourceId: string;
  command: Command;
  signal: AbortSignal;
}) => {
  const options = command.optsWithGlobals<ContainerCommandOptions>();
  const { runContainerAction } = await import('./container-action.js');

  await runContainerAction({
    action,
    resourceId,
    project: options.project,
    imageTag: options.imageTag ?? null,
    apiUrl: options.apiUrl,
    json: options.json === true,
    logs: options.logs === true,
    debug: options.debug === true,
    waitTimeoutSeconds: options.wait === true ? options.timeout : null,
    signal,
  });
};

export const registerContainerCommands = ({ program, signal }: { program: Command; signal: AbortSignal }) => {
  const ce = program.command('ce').description('Container Engine: redeploy, start, stop, restart, domains');
  ce.action(() => {
    ce.outputHelp();
  });
  ce.command('redeploy')
    .summary('Redeploy with the saved configuration or a new image tag')
    .description('Redeploy one application with its saved configuration or a new image tag')
    .argument('<resource>', 'Container Engine resource UUID or exact name')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--image-tag <tag>', "Save and deploy this tag of the application's current image")
    .option('--json', 'Print the accepted operation as JSON')
    .option('--wait', 'Wait until the operation finishes; exit 1 if it fails')
    .option('--logs', 'Print deployment output while waiting (requires --wait)')
    .addOption(waitTimeoutOption())
    .action(async (resourceId: string, _options, command: Command) => {
      await runContainerCommand({ action: 'redeploy', resourceId, command, signal });
    });
  for (const action of ['start', 'stop', 'restart'] as const) {
    const lifecycle = ce
      .command(action)
      .summary(lifecycleDescriptions[action])
      .description(`${lifecycleDescriptions[action]}; returns acceptance, not completion`)
      .argument('<resource>', 'Container Engine resource UUID or exact name')
      .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
      .option('--json', 'Print the accepted operation as JSON')
      .option('--wait', 'Wait until the operation finishes; exit 1 if it fails');

    if (action !== 'stop') {
      lifecycle.option('--logs', 'Print deployment output while waiting (requires --wait)');
    }

    lifecycle.addOption(waitTimeoutOption()).action(async (resourceId: string, _options, command: Command) => {
      await runContainerCommand({ action, resourceId, command, signal });
    });
  }
  registerDomainCommands({ parent: ce, product: 'ce', signal });
};
