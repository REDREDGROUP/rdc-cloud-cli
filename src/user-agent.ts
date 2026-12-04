import { readFileSync } from 'node:fs';
import { z } from 'zod';

const manifest = z
  .object({ version: z.string().regex(/^[0-9A-Za-z.+-]+$/) })
  .parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')));
export const cliVersion = manifest.version;
export const userAgent = `rdc-cli/${cliVersion} (${process.platform}; ${process.arch}) Node/${process.versions.node}`;
