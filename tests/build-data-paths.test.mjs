import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { buildEnvironment } from '../scripts/build-snapshot.mjs';

const root = fs.mkdtempSync(path.join(tmpdir(), 'eremite-data-path-test-'));
const source = process.cwd();
// Load the unchanged actual database module after switching cwd to a fresh
// synthetic runtime root. Only the shared code imports resolve to source.
const program = `
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {registerHooks} from 'node:module';
const source=process.cwd();
registerHooks({resolve(specifier,context,next){if(specifier.startsWith('@/'))return {url:pathToFileURL(path.join(source,'src',specifier.slice(2)+'.ts')).href,shortCircuit:true};return next(specifier,context);}});
process.chdir(process.argv[1]);
const database=await import(pathToFileURL(path.join(source,'src/platform/db/database.ts')).href);
const db=database.db();
const integrity=db.prepare('PRAGMA integrity_check').get().integrity_check;
db.close();
console.log(JSON.stringify({data:database.dataDirectory,database:database.databasePath,files:database.filesDirectory,backups:database.backupsDirectory,integrity}));
`;
try {
  for (const mode of ['default', 'relative', 'absolute']) {
    const cwd = path.join(root, mode); fs.mkdirSync(path.join(cwd, 'db'), { recursive: true });
    fs.cpSync(path.join(source, 'db/migrations'), path.join(cwd, 'db/migrations'), { recursive: true });
    const env = buildEnvironment({ work: path.join(root, mode + '-environment'), source: cwd, nonce: 'test-only' });
    env.EREMITE_DATA_DIR = mode === 'default' ? '' : mode === 'relative' ? 'relative-data' : path.join(root, 'absolute-data');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, cwd], { cwd: source, env, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const actual = JSON.parse(result.stdout.trim());
    const expected = mode === 'default' ? path.join(cwd, 'data') : mode === 'relative' ? path.join(cwd, 'relative-data') : path.join(root, 'absolute-data');
    assert.deepEqual(actual, { data: expected, database: path.join(expected, 'app.sqlite'), files: path.join(expected, 'files'), backups: path.join(expected, 'backups'), integrity: 'ok' });
    assert.ok(fs.statSync(actual.database).isFile());
    console.log(`PASS actual SQLite startup and default/override directory semantics: ${mode}`);
  }
} finally {
  if (path.dirname(path.resolve(root)) !== path.resolve(tmpdir())) throw Error('unsafe semantic-test cleanup');
  fs.rmSync(root, { recursive: true, force: true });
}
