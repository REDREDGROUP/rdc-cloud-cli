#!/usr/bin/env node
import { CommanderError } from 'commander';
import { createProgram } from './cli-program.js';
import { createUpdateCheck, UpdateInstalled } from './update-check.js';

const run = async () => {
  const args = process.argv.slice(2);
  const separator = args.indexOf('--');
  const ownArgs = separator === -1 ? args : args.slice(0, separator);
  const runtimeCommand = separator === -1 ? [] : args.slice(separator + 1);
  const controller = new AbortController();
  const abort = () => controller.abort('SIGINT');
  const terminate = () => controller.abort('SIGTERM');
  // Keep handlers registered until cleanup, including dependency exit handlers.
  process.on('SIGINT', abort);
  process.on('SIGTERM', terminate);
  const updateCheck = createUpdateCheck({
    signal: controller.signal,
    isOutputTerminal: process.stderr.isTTY === true,
    isInputTerminal: process.stdin.isTTY === true,
    environment: process.env,
  });
  try {
    const program = createProgram(controller.signal, runtimeCommand, separator !== -1);
    program.hook('preAction', async (_root, command) => {
      await updateCheck.announce({ commandName: command.name() });
    });
    await program.parseAsync(ownArgs, { from: 'user' });
    await updateCheck.settle();
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', terminate);
  }
};
run().catch((error: unknown) => {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode;
    return;
  }

  if (error instanceof UpdateInstalled) {
    console.error(error.message);
    return;
  }

  if (error === 'SIGINT' || error === 'SIGTERM') {
    process.exitCode = error === 'SIGINT' ? 130 : 143;
    console.error('Cancelled.');
    return;
  }

  if (error instanceof Error && error.name === 'AbortError') {
    console.error('Cancelled.');
  } else if (error instanceof Error && error.name !== 'ZodError') {
    console.error(error.message);
  } else {
    console.error('Unexpected API response.');
  }

  process.exitCode = 1;
});
