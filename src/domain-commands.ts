import { type Command, InvalidArgumentError } from 'commander';
import type { DomainProduct } from './domain-action.js';

type DomainCommandOptions = {
  project: string;
  apiUrl?: string;
  json?: boolean;
  debug?: boolean;
  port?: number;
  yes?: boolean;
};

const resourceArguments: Record<DomainProduct, { name: string; description: string }> = {
  ce: { name: '<resource>', description: 'Container Engine resource UUID or exact name' },
  ca: { name: '<application>', description: 'Application UUID or exact name' },
};

const parsePort = (value: string) => {
  const port = Number(value);
  const isValid = Number.isInteger(port) && port >= 1 && port <= 65535;

  if (!isValid) {
    throw new InvalidArgumentError('Use a port from 1 to 65535.');
  }

  return port;
};

const readScope = ({
  product,
  resourceId,
  command,
  signal,
}: {
  product: DomainProduct;
  resourceId: string;
  command: Command;
  signal: AbortSignal;
}) => {
  const options = command.optsWithGlobals<DomainCommandOptions>();

  return {
    scope: {
      product,
      resourceId,
      project: options.project,
      apiUrl: options.apiUrl,
      json: options.json === true,
      debug: options.debug === true,
      signal,
    },
    options,
  };
};

/** Adds the `domain` command group to a product group (`rdc ce` or `rdc ca`). */
export const registerDomainCommands = ({
  parent,
  product,
  signal,
}: {
  parent: Command;
  product: DomainProduct;
  signal: AbortSignal;
}) => {
  const resource = resourceArguments[product];
  const domain = parent.command('domain').description('List, add, remove, check and configure domains');
  domain.action(() => {
    domain.outputHelp();
  });
  domain
    .command('list')
    .description('List the platform address and custom domains with their connection state')
    .argument(resource.name, resource.description)
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--json', 'Print the domains as JSON')
    .action(async (resourceId: string, _options, command: Command) => {
      const { listDomains } = await import('./domain-action.js');
      const { scope } = readScope({ product, resourceId, command, signal });

      await listDomains(scope);
    });

  const add = domain
    .command('add')
    .description('Add a custom domain and print the CNAME record to create at your DNS provider')
    .argument(resource.name, resource.description)
    .argument('<hostname>', 'Lowercase hostname, for example shop.example.com')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--json', 'Print the added domain as JSON');

  if (product === 'ce') {
    add.requiredOption('--port <port>', 'Internal HTTP port the domain routes to', parsePort);
  }

  add.action(async (resourceId: string, hostname: string, _options, command: Command) => {
    const { addDomain } = await import('./domain-action.js');
    const { scope, options } = readScope({ product, resourceId, command, signal });

    await addDomain({ ...scope, hostname, port: options.port ?? null });
  });
  domain
    .command('remove')
    .description('Remove a custom domain; the hostname stops serving the resource at once')
    .argument(resource.name, resource.description)
    .argument('<hostname>', 'Custom domain to remove')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--yes', 'Remove without a confirmation prompt')
    .option('--json', 'Print the result as JSON')
    .action(async (resourceId: string, hostname: string, _options, command: Command) => {
      const { removeDomain } = await import('./domain-action.js');
      const { scope, options } = readScope({ product, resourceId, command, signal });

      await removeDomain({ ...scope, hostname, yes: options.yes === true });
    });
  domain
    .command('verify')
    .description('Check the connection of a domain again, for example after changing DNS')
    .argument(resource.name, resource.description)
    .argument('<hostname>', 'Domain to check')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--json', 'Print the domain as JSON')
    .action(async (resourceId: string, hostname: string, _options, command: Command) => {
      const { verifyDomain } = await import('./domain-action.js');
      const { scope } = readScope({ product, resourceId, command, signal });

      await verifyDomain({ ...scope, hostname });
    });
  domain
    .command('set-primary')
    .description('Make a connected custom domain the primary custom domain')
    .argument(resource.name, resource.description)
    .argument('<hostname>', 'Custom domain to make primary')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--json', 'Print the domain as JSON')
    .action(async (resourceId: string, hostname: string, _options, command: Command) => {
      const { setPrimaryDomain } = await import('./domain-action.js');
      const { scope } = readScope({ product, resourceId, command, signal });

      await setPrimaryDomain({ ...scope, hostname });
    });

  if (product !== 'ce') {
    return;
  }

  domain
    .command('set-port')
    .description('Route a domain to another internal HTTP port')
    .argument(resource.name, resource.description)
    .argument('<hostname>', 'Platform address or custom domain to change')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .requiredOption('--port <port>', 'Internal HTTP port the domain routes to', parsePort)
    .option('--json', 'Print the domain as JSON')
    .action(async (resourceId: string, hostname: string, _options, command: Command) => {
      const { setDomainPort } = await import('./domain-action.js');
      const { scope, options } = readScope({ product, resourceId, command, signal });

      if (options.port === undefined) {
        throw new InvalidArgumentError('Specify --port <port>.');
      }

      await setDomainPort({ ...scope, hostname, port: options.port });
    });
  domain
    .command('enable')
    .description('Turn the platform address on')
    .argument(resource.name, resource.description)
    .argument('<hostname>', 'Platform address to turn on')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--json', 'Print the domain as JSON')
    .action(async (resourceId: string, hostname: string, _options, command: Command) => {
      const { enableDomain } = await import('./domain-action.js');
      const { scope } = readScope({ product, resourceId, command, signal });

      await enableDomain({ ...scope, hostname });
    });
  domain
    .command('disable')
    .description('Turn the platform address off; it stops serving the container until it is turned on again')
    .argument(resource.name, resource.description)
    .argument('<hostname>', 'Platform address to turn off')
    .requiredOption('--project <uuid>', 'Owning project UUID (not slug)')
    .option('--yes', 'Turn it off without a confirmation prompt')
    .option('--json', 'Print the domain as JSON')
    .action(async (resourceId: string, hostname: string, _options, command: Command) => {
      const { disableDomain } = await import('./domain-action.js');
      const { scope, options } = readScope({ product, resourceId, command, signal });

      await disableDomain({ ...scope, hostname, yes: options.yes === true });
    });
};
