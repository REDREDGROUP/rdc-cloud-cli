import { writeDebug } from './api-request.js';
import { waitForOperation } from './container-operation-wait.js';
import {
  createDatabaseClient,
  createdSchema,
  type DatabaseKind,
  type DatabaseOptions,
  type DatabaseProposal,
  databaseLabels,
  optionsSchema,
  proposalSchema,
} from './database-api.js';

const RESOURCE_NAME_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

type Selection = { server?: string; plan: string; engineVersion?: string };

const formatMemory = (memoryMb: number) => (memoryMb >= 1024 ? `${memoryMb / 1024} GB` : `${memoryMb} MB`);

const formatSpecification = ({
  cpuCores,
  memoryMb,
  diskGb,
}: {
  cpuCores: number;
  memoryMb: number;
  diskGb: number | null;
}) => {
  const disk = diskGb === null ? '' : `, ${diskGb} GB disk`;

  return `${cpuCores} vCPU, ${formatMemory(memoryMb)} memory${disk}`;
};

const pickByIdOrName = <T extends { id: string; name: string }>({
  items,
  value,
  label,
}: {
  items: T[];
  value: string;
  label: string;
}) => {
  const matches = items.filter((item) => item.id === value || item.name === value);

  if (matches.length !== 1) {
    const names = items.map((item) => item.name).join(', ') || 'none';
    throw new Error(`Unknown or ambiguous ${label} "${value}". Available: ${names}.`);
  }

  return matches[0];
};

export const resolveSelection = ({ options, selection }: { options: DatabaseOptions; selection: Selection }) => {
  const plan = pickByIdOrName({ items: options.plans, value: selection.plan, label: 'plan' });
  const planServers = options.servers.filter((server) => plan.serverIds.includes(server.id));
  const hasSingleServer = planServers.length === 1;

  if (selection.server === undefined && !hasSingleServer) {
    const names = planServers.map((server) => server.name).join(', ') || 'none';
    throw new Error(`Specify --server. Servers offering plan ${plan.name}: ${names}.`);
  }

  const server =
    selection.server === undefined
      ? planServers[0]
      : pickByIdOrName({ items: planServers, value: selection.server, label: 'server for this plan' });
  const requestedVersion = selection.engineVersion;
  const version =
    requestedVersion === undefined
      ? options.versions.find((item) => item.isDefault)
      : options.versions.find((item) => item.id === requestedVersion || item.version === requestedVersion);

  if (!version) {
    const versions = options.versions.map((item) => item.version).join(', ') || 'none';
    throw new Error(`Specify a valid --engine-version. Available: ${versions}.`);
  }

  return { serverId: server.id, planId: plan.id, versionId: version.id };
};

const printOptions = ({ options }: { options: DatabaseOptions }) => {
  const serverNames = new Map(options.servers.map((server) => [server.id, server.name]));
  const lines = ['Plans:'];

  for (const plan of options.plans) {
    const servers = plan.serverIds.map((id) => serverNames.get(id) ?? id).join(', ');
    lines.push(
      `  ${plan.name}  ${formatSpecification(plan)}  ${plan.currency} ${plan.monthlyEstimate}/month  servers: ${servers}`,
    );
  }

  lines.push('Versions:');

  for (const version of options.versions) {
    lines.push(`  ${version.engine} ${version.version}${version.isDefault ? ' (default)' : ''}`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);
};

const printProposal = ({ kind, proposal }: { kind: DatabaseKind; proposal: DatabaseProposal }) => {
  const lines = [
    `New ${databaseLabels[kind].title}`,
    `  Name:     ${proposal.name}`,
    `  Server:   ${proposal.serverName}`,
    `  Plan:     ${proposal.planName} (${formatSpecification(proposal)})`,
    `  Version:  ${proposal.engine} ${proposal.version}`,
    `  Price:    ${proposal.currency} ${proposal.hourlyPrice}/hour, about ${proposal.currency} ${proposal.monthlyEstimate}/month`,
    `  Expires:  ${proposal.expiresAt}`,
  ];

  process.stderr.write(`${lines.join('\n')}\n`);
};

const confirmProposal = async ({ kind, signal }: { kind: DatabaseKind; signal: AbortSignal }) => {
  const isInteractive = process.stdin.isTTY === true && process.stderr.isTTY === true;

  if (!isInteractive) {
    throw new Error('Confirmation required. Review the proposal and pass --yes to create without a prompt.');
  }

  const { confirm } = await import('@inquirer/prompts');
  const isConfirmed = await confirm(
    { message: `Create this ${databaseLabels[kind].title}? It is billed while it exists.`, default: false },
    { signal, output: process.stderr },
  );

  if (!isConfirmed) {
    throw new Error('Cancelled. Nothing was created.');
  }
};

export const listDatabaseOptions = async ({
  kind,
  project,
  apiUrl,
  json,
  debug,
  signal,
}: {
  kind: DatabaseKind;
  project: string;
  apiUrl: string | undefined;
  json: boolean;
  debug: boolean;
  signal: AbortSignal;
}) => {
  const client = await createDatabaseClient({ apiUrl, project, kind, debug, signal });

  const options = await client.request({
    path: '/options',
    method: 'GET',
    body: undefined,
    schema: optionsSchema,
    status: 200,
  });

  if (json) {
    process.stdout.write(`${JSON.stringify(options)}\n`);
    return;
  }

  printOptions({ options });
};

export const createDatabase = async ({
  kind,
  name,
  project,
  selection,
  apiUrl,
  yes,
  json,
  debug,
  waitTimeoutSeconds,
  signal,
}: {
  kind: DatabaseKind;
  name: string;
  project: string;
  selection: Selection;
  apiUrl: string | undefined;
  yes: boolean;
  json: boolean;
  debug: boolean;
  waitTimeoutSeconds: number | null;
  signal: AbortSignal;
}) => {
  if (!RESOURCE_NAME_PATTERN.test(name)) {
    throw new Error('Use a name of 6–30 lowercase letters, digits or hyphens that starts with a letter.');
  }

  if (json && !yes) {
    throw new Error('--json requires --yes because the confirmation prompt cannot be shown.');
  }

  const client = await createDatabaseClient({ apiUrl, project, kind, debug, signal });

  const options = await client.request({
    path: '/options',
    method: 'GET',
    body: undefined,
    schema: optionsSchema,
    status: 200,
  });
  const selected = resolveSelection({ options, selection });
  const proposal = await client.request({
    path: '/proposals',
    method: 'POST',
    body: { name, ...selected },
    schema: proposalSchema,
    status: 201,
  });

  if (!json) {
    printProposal({ kind, proposal });
  }

  if (!yes) {
    await confirmProposal({ kind, signal });
  }

  const created = await client.request({
    path: `/proposals/${proposal.proposalId}/create`,
    method: 'POST',
    body: undefined,
    schema: createdSchema,
    status: 202,
  });

  writeDebug({ debug, message: `resource ${created.resourceId} operation ${created.operationId} accepted` });

  if (!json) {
    process.stdout.write(
      `Create accepted (not completed).\nResource: ${created.resourceId}\nOperation: ${created.operationId}\n`,
    );
  }

  if (waitTimeoutSeconds === null) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ proposal, ...created })}\n`);
    }

    return;
  }

  if (!json) {
    process.stderr.write('Waiting for the operation to finish...\n');
  }

  const status = await waitForOperation({
    endpoint: client.endpoint,
    token: client.token,
    project,
    operationId: created.operationId,
    timeoutSeconds: waitTimeoutSeconds,
    signal,
    debug,
  });
  const isSucceeded = status === 'SUCCEEDED';

  if (json) {
    process.stdout.write(`${JSON.stringify({ proposal, ...created, status })}\n`);
  }

  if (!isSucceeded) {
    throw new Error(`Operation ${created.operationId} ${status.toLowerCase()}. Check the resource in Console.`);
  }

  if (!json) {
    process.stdout.write('Operation succeeded.\n');
  }
};
