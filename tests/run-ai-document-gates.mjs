import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = await mkdtemp(path.join(tmpdir(), 'eremite-a1-gate-'));
const env = { ...process.env, EREMITE_DATA_DIR: path.join(root, 'data'), TEMP: path.join(root, 'temp'), TMP: path.join(root, 'temp'), EREMITE_TOOL_WORKSPACE_DIR: path.join(root, 'temp') };
for (const key of Object.keys(env)) if (key.startsWith('EREMITE_AI_') || ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'].includes(key)) delete env[key];
await mkdir(env.EREMITE_DATA_DIR); await mkdir(env.TEMP);
const mode = process.argv[2] ?? 'parser';
const npmModes = { verify: 'verify', ai: 'test:ai', build: 'build', 'legacy-http': 'test:ai:http' };
const testModes = { parser: 'document-reader', process: 'document-process-isolation', host: 'ai-document-reading', http: 'ai-document-http', browser: 'ai-document-browser', initialization: 'ask-eremite-initialization' };
if (!(mode in npmModes) && !(mode in testModes)) throw new Error('unknown_gate');
const commands = mode in npmModes ? [['npm', 'run', npmModes[mode]]] : [[process.execPath, ...process.argv.slice(3), '--import', './tests/register-typescript-loader.mjs', `tests/${testModes[mode]}.test.mjs`]];
if (mode === 'host' || mode === 'http') commands.push([process.execPath, '--import', './tests/register-typescript-loader.mjs', `tests/${mode === 'host' ? 'ai-provider-history' : 'ai-document-privacy-http'}.test.mjs`]);
try {
  for (const [binary, ...args] of commands) {
    const command = binary === 'npm' ? process.execPath : binary;
    const parameters = binary === 'npm' ? [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args] : args;
    const code = await new Promise((resolve, reject) => {
      const child = spawn(command, parameters, { env, stdio: 'inherit', shell: false });
      child.once('error', reject); child.once('exit', (code, signal) => { if (code !== 0) console.error('Gate process exit:', code, signal); resolve(code); });
    });
    if (code !== 0) { process.exitCode = code ?? 1; break; }
  }
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
