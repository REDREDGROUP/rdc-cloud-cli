export const writeJson = (value: unknown) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};
