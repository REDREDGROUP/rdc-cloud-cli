// Prompts are drawn on standard error, so both it and standard input must be a terminal.
export const isInteractiveTerminal = () => {
  const isInteractive = process.stdin.isTTY === true && process.stderr.isTTY === true;

  return isInteractive;
};
