export const PACKAGE_NAME = '@redredgroup/rdc-cli';

export const releaseVersionPattern = /^\d+\.\d+\.\d+$/;

const parseVersion = (version: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version);

  if (!match) {
    return null;
  }

  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], isPrerelease: match[4] !== undefined };
};

export const isOlderVersion = ({ current, target }: { current: string; target: string }) => {
  const currentVersion = parseVersion(current);
  const targetVersion = parseVersion(target);

  if (!currentVersion || !targetVersion) {
    return false;
  }

  for (const [index, number] of currentVersion.numbers.entries()) {
    if (number !== targetVersion.numbers[index]) {
      const isLower = number < targetVersion.numbers[index];

      return isLower;
    }
  }

  // 1.2.0-beta.1 comes before the 1.2.0 release.
  const isPrereleaseOfTarget = currentVersion.isPrerelease && !targetVersion.isPrerelease;

  return isPrereleaseOfTarget;
};
