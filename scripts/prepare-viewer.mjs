import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const read = name => readFileSync(path.join(root, name));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(read('cloud/web/vendor/pdf-assets.json'));
const dependency = JSON.parse(read('package-lock.json')).packages['node_modules/pdfjs-dist'];
if (manifest.version !== dependency.version || manifest.packageIntegrity !== dependency.integrity)
  throw Error('PDF.js package and browser manifest disagree');

for (const name of ['pdf', 'pdf.worker']) {
  const relative = 'cloud/web/vendor/' + name + '.mjs';
  const target = path.join(root, relative);
  if (realpathSync(path.dirname(target)) !== path.dirname(target)) throw Error('Unexpected viewer directory');
  const data = read('node_modules/pdfjs-dist/build/' + name + '.min.mjs');
  if (hash(data) !== manifest.files[relative]) throw Error('PDF.js digest mismatch: ' + name);
  if (existsSync(target)) {
    if (!lstatSync(target).isFile() || hash(read(relative)) !== manifest.files[relative])
      throw Error('Unexpected local PDF.js asset: ' + name);
    continue;
  }
  const temp = target + '.' + randomUUID();
  writeFileSync(temp, data, { flag: 'wx' });
  renameSync(temp, target);
}
console.log('PDF.js ' + manifest.version + ' verified');
