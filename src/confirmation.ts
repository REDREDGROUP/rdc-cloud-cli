/** Asks a yes/no question on the terminal. Refuses when there is no terminal to ask on. */
export const confirmOrThrow = async ({
  message,
  nonInteractiveError,
  cancelledError,
  signal,
}: {
  message: string;
  nonInteractiveError: string;
  cancelledError: string;
  signal: AbortSignal;
}) => {
  const isInteractive = process.stdin.isTTY === true && process.stderr.isTTY === true;

  if (!isInteractive) {
    throw new Error(nonInteractiveError);
  }

  const { confirm } = await import('@inquirer/prompts');
  const isConfirmed = await confirm({ message, default: false }, { signal, output: process.stderr });

  if (!isConfirmed) {
    throw new Error(cancelledError);
  }
};
