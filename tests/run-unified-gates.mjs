import { spawnSync } from 'node:child_process';

const preload = ['--import', './tests/unified-test-environment.mjs'];
const tests = [
 ['tests/browser-isolation.test.mjs'],
 ['tests/host-configuration.test.mjs'],
 [...preload, 'tests/workspace-export.test.mjs'],
 ['tests/cloud-mail-provider.test.mjs'],
 ['tests/cloud-email-code-mail.test.mjs'],
 ['tests/cloud-email-authentication.test.mjs'],
 ['tests/cloud-support.test.mjs'],
 [...preload, 'tests/unified-ai-http.test.mjs'],
 [...preload, 'tests/unified-windows-device-credential.test.mjs'],
 ['tests/unified-offline-viewer.test.mjs'],
 ['tests/cloud-tool-file-batch.test.mjs'],
 [...preload, 'tests/unified-sync-http.test.mjs', '--large'],
 ['tests/unified-replica.test.mjs'],
 ['tests/unified-sqlite-replica.test.mjs'],
 ['tests/unified-import-plan.test.mjs'],
 [...preload, 'tests/unified-file-sync.test.mjs'],
 [...preload, 'tests/unified-import.test.mjs'],
 [...preload, 'tests/unified-native-host.test.mjs'],
 [...preload, 'tests/unified-import-runtime.test.mjs'],
];

// The unified fixtures allocate their own data roots. The Host verification step
// may already export a different root, which must never reach these children.
const env = { ...process.env };
delete env.EREMITE_DATA_DIR;
for (const args of tests) {
 const result = spawnSync(process.execPath, args, { env, stdio: 'inherit', windowsHide: true });
 if (result.error || result.status !== 0) {
  process.exitCode = result.status || 1;
  break;
 }
}
