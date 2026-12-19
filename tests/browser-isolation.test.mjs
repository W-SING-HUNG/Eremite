// This guard never starts a browser. It is also safe on the regular CI host.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { launchIsolatedBrowser, readBridgeFrames } from './isolated-browser.mjs';

const input = new PassThrough();
const frames = [];
const stopReading = readBridgeFrames(input, ([operation]) => {
  frames.push(operation);
  if (operation === 'devtools') stopReading();
});
input.write('["ready"]\n["devtools"]\n["accept","late",1234]\n');
input.end('["accept","later",1234]\n');
assert.deepEqual(frames, ['ready', 'devtools'], 'No new fixture connections during shutdown');

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const paths = readdirSync(new URL('.', import.meta.url), {recursive:true});
const guarded = [];
for (const file of paths.filter(name => /\.(?:mjs|js|ts|ps1|cmd|cjs)$/u.test(name))) {
  if (file === 'browser-isolation.test.mjs') continue;
  const text = read(file);
  assert.doesNotMatch(text, /(?:chrome|msedge|chromedriver)\.exe|--user-data-dir\b/iu, 'No Windows browser launch in ' + file);
  if (/\bchromium\.(?:launch|launchPersistentContext)\s*\(/u.test(text)) {
    assert.match(text, /^import '\.\/require-isolated-playwright\.mjs';/u, 'Native Playwright entry without host guard: ' + file);
    guarded.push(file);
  }
}
assert(guarded.length >= 7);
const adapter = read('isolated-browser.mjs');
for (const option of ["'--unshare-all'", "'--die-with-parent'", "'--user', 'nobody'", "'wsl.exe'"]) {
  assert(adapter.includes(option));
}
const worker = read('isolated-chrome.py');
assert.match(worker, /--remote-debugging-pipe/u);
assert.doesNotMatch(worker, /--no-sandbox|--disable-setuid-sandbox|--remote-debugging-port/u);
const fixture = read('unified-browser.test.mjs');
assert(fixture.includes('launchIsolatedBrowser(temporary, certificatePin, { interactive })'));
assert(fixture.includes("const interactive = process.argv.includes('--preview-workspace')"));
assert(adapter.includes("const display = interactive ? [") && adapter.includes("'/run/eremite/wayland-0'"));
assert(worker.includes('if not Path("/run/eremite/wayland-0").is_socket()'));
assert(worker.includes('os.getenv("WSL_INTEROP")') && worker.includes('Path("/mnt").exists()'));
assert(!fixture.includes('spawn(chromePath'));
assert(fixture.includes('session:outsider'), 'preview uses an ordinary synthetic account');
if (process.platform === 'win32') {
  await assert.rejects(import('./require-isolated-playwright.mjs'), /Local Chromium launch blocked/u);
  const configured = process.env.EREMITE_BROWSER_WSL_DISTRO;
  try {
    delete process.env.EREMITE_BROWSER_WSL_DISTRO;
    assert.throws(() => launchIsolatedBrowser('', ''), /isolated WSL2/u);
  } finally {
    if (configured !== undefined) process.env.EREMITE_BROWSER_WSL_DISTRO = configured;
  }
}
console.log(JSON.stringify({test:'browser-launch-boundary',guarded,host:process.platform,launch:false}));
