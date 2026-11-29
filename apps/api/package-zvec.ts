import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

// Zvec's loader resolves the native binary at runtime. Include its local packages in the standalone build.
const zvec = resolve(dirname(import.meta.resolveSync('@zvec/zvec')), '..');
const requireFromZvec = createRequire(join(zvec, 'package.json'));
const destination = resolve(import.meta.dir, '../../dist/node_modules');
const scope = join(destination, '@zvec');
mkdirSync(scope, { recursive: true });
cpSync(zvec, join(scope, 'zvec'), { recursive: true });

const detectLibc = dirname(requireFromZvec.resolve('detect-libc/package.json'));
cpSync(detectLibc, join(destination, 'detect-libc'), { recursive: true });

if (!existsSync(join(zvec, 'zvec_node_binding.node'))) {
  const { packageName, packageDirName } = requireFromZvec('./src/prebuilt.js').resolvePrebuiltTarget();
  cpSync(dirname(requireFromZvec.resolve(packageName)), join(scope, packageDirName), { recursive: true });
}
