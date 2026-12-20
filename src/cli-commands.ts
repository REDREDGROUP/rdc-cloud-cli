import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import { cliVersion } from './user-agent.js';

export const registerCliCommands = ({ program, signal }: { program: Command; signal: AbortSignal }) => {
  program.helpCommand('help [command]', 'Show help for a command');
  program
    .command('update')
    .summary('Install the newest rdc release')
    .description('Install the newest rdc release with the package manager that installed it')
    .action(async () => {
      const { updateCommand } = await import('./update.js');
      process.exitCode = await updateCommand({ signal });
    });
  program
    .command('completion')
    .description('Print a shell completion script')
    .argument('<shell>', 'bash, zsh or fish')
    .action(async (shell: string) => {
      if (!['bash', 'zsh', 'fish'].includes(shell)) {
        throw new Error('Use rdc completion bash, zsh or fish.');
      }
      const script = await readFile(new URL(`../completions/rdc.${shell}`, import.meta.url), 'utf8');
      process.stdout.write(script);
    });
  program
    .command('version')
    .description('Show the installed version')
    .action(() => {
      console.log(cliVersion);
    });
};
