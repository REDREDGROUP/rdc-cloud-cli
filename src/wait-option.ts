import { InvalidArgumentError, Option } from 'commander';

export const parseTimeoutSeconds = (value: string) => {
  const seconds = Number(value);
  const isValidTimeout = Number.isInteger(seconds) && seconds >= 10 && seconds <= 3600;

  if (!isValidTimeout) {
    throw new InvalidArgumentError('Use whole seconds from 10 to 3600.');
  }

  return seconds;
};

export const waitTimeoutOption = () =>
  new Option('--timeout <seconds>', 'Maximum time to wait with --wait').default(900).argParser(parseTimeoutSeconds);
