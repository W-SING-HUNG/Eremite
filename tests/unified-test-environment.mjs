// Test harness only. Keep process temporaries and default data inside this candidate.
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const candidate = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const root = path.join(candidate, 'synthetic');
mkdirSync(root, { recursive: true });
if (lstatSync(root).isSymbolicLink() || realpathSync(root) !== root) throw new Error('invalid_unified_synthetic_root');
process.env.TMP = root;
process.env.TEMP = root;
process.env.EREMITE_TEST_TMPDIR = root;
process.env.NEXT_TELEMETRY_DISABLED = '1';
if (!process.env.EREMITE_DATA_DIR) process.env.EREMITE_DATA_DIR = path.join(root, 'unused-data');
else {
  const relative = path.relative(root, path.resolve(process.env.EREMITE_DATA_DIR));
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('unified_test_data_outside_fixture_root');
  }
}
