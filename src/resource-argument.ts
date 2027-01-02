export const assertResourceArgument = ({ value, error }: { value: string; error: string }) => {
  const isDotSegment = value === '.' || value === '..';
  const isValid = value.length <= 100 && /\S/.test(value) && !isDotSegment;

  if (!isValid) {
    throw new Error(error);
  }
};
