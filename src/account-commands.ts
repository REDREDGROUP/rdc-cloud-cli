import type { Command } from 'commander';
import { DEFAULT_API_URL } from './api-endpoint.js';

type AccountCommandOptions = { apiUrl?: string; debug?: boolean };

export const registerAccountCommands = ({ program, signal }: { program: Command; signal: AbortSignal }) => {
  program
    .command('login')
    .summary('Sign in with browser approval')
    .description('Sign in using browser approval; save your token in the OS vault')
    .option('--no-browser', 'Display the approval URL without opening a browser')
    .option('--device-name <name>', 'Label this CLI session')
    .action(async (_options, command: Command) => {
      const options = command.optsWithGlobals<{ apiUrl?: string; browser: boolean; deviceName?: string }>();
      const { login } = await import('./login.js');
      await login({
        apiUrl: options.apiUrl ?? DEFAULT_API_URL,
        noBrowser: !options.browser,
        deviceName: options.deviceName,
        signal,
      });
    });
  for (const name of ['whoami', 'logout'] as const) {
    program
      .command(name)
      .summary(name === 'whoami' ? 'Show the authenticated account' : 'Sign out and revoke the active token')
      .description(
        name === 'whoami' ? 'Show the authenticated account' : 'Revoke the active token; clear its saved login if used',
      )
      .action(async (_options, command: Command) => {
        const { apiUrl, debug } = command.optsWithGlobals<AccountCommandOptions>();
        const { accountCommand } = await import('./account.js');
        await accountCommand({ command: name, apiUrl, debug: debug === true, signal });
      });
  }
};
