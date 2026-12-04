import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const stage = join(root, '.release', 'package');
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
delete manifest.scripts;
delete manifest.devDependencies;
delete manifest.publishConfig.directory;
delete manifest.publishConfig.linkDirectory;

await rm(stage, { recursive: true, force: true });
try {
  await mkdir(join(stage, 'dist'), { recursive: true });
  await mkdir(join(stage, 'completions'));
  const files = await readdir(join(root, 'dist'), { withFileTypes: true });
  for (const file of files) {
    if (file.isFile() && file.name.endsWith('.js')) {
      await copyFile(join(root, 'dist', file.name), join(stage, 'dist', file.name));
    }
  }
  for (const shell of ['bash', 'zsh', 'fish']) {
    await copyFile(join(root, 'completions', `rdc.${shell}`), join(stage, 'completions', `rdc.${shell}`));
  }
  await copyFile(join(root, 'README.md'), join(stage, 'README.md'));
  for (const file of ['LICENSE', 'NOTICE']) {
    await copyFile(join(root, file), join(stage, file));
  }
  await writeFile(join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
} catch (error) {
  await rm(stage, { recursive: true, force: true });
  throw error;
}
