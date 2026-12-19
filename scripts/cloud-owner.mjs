// Offline owner ceremony. No public route imports this operational composition.
// All secrets enter/leave protected files; command arguments and logs contain paths/status only.
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCloudRuntime } from '../cloud/runtime/data.mjs';
import { loadCloudKeyring } from '../cloud/runtime/secrets.mjs';
import { validateCloudConfiguration } from '../src/platform/runtime/target.mjs';
import { createOwnerMaintenance } from '../cloud/identity/identity.mjs';
const failure = code => Object.assign(new Error(code), { code });
const artifactRoot = fileURLToPath(new URL('../', import.meta.url));
function external(filename, dataRoot) { if (typeof filename !== 'string' || !path.isAbsolute(filename))
    throw failure('cloud_owner_file_invalid'); const absolute = path.resolve(filename); for (const root of [dataRoot, artifactRoot]) {
    const relative = path.relative(root, absolute);
    if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)))
        throw failure('cloud_owner_file_invalid');
} for (let part = path.dirname(absolute);; part = path.dirname(part)) {
    if (lstatSync(part).isSymbolicLink())
        throw failure('cloud_owner_file_invalid');
    if (path.dirname(part) === part)
        break;
} return absolute; }
function readInput(filename, dataRoot) { const absolute = external(filename, dataRoot); const stat = lstatSync(absolute); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16384 || realpathSync(absolute) !== absolute || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
    throw failure('cloud_owner_file_invalid'); const record = JSON.parse(readFileSync(absolute, 'utf8')); if (!record || typeof record !== 'object' || Array.isArray(record))
    throw failure('cloud_owner_input_invalid'); return record; }
let runtime, output, outputPath, completed = false;
try {
    const command = process.argv[2];
    if (!['provision', 'activate', 'reset', 'status'].includes(command))
        throw failure('cloud_owner_command_invalid');
    const options = {};
    for (let i = 3; i < process.argv.length; i += 2) {
        const name = process.argv[i];
        if (!['--input', '--output'].includes(name) || !process.argv[i + 1] || Object.hasOwn(options, name))
            throw failure('cloud_owner_command_invalid');
        options[name] = process.argv[i + 1];
    }
    if (command === 'status' && Object.keys(options).length)
        throw failure('cloud_owner_command_invalid');
    if (command !== 'status' && !options['--input'])
        throw failure('cloud_owner_command_invalid');
    if (['provision', 'reset'].includes(command) !== Boolean(options['--output']))
        throw failure('cloud_owner_command_invalid');
    const config = validateCloudConfiguration();
    const keys = loadCloudKeyring(process.env.EREMITE_CLOUD_KEYS_FILE, { dataRoot: config.dataDirectory, artifactRoot });
    const input = command === 'status' ? null : readInput(options['--input'], config.dataDirectory);
    if (input) {
        const allowed = command === 'activate' ? ['activationToken', 'totp', 'recoveryAcknowledged'] : ['login', 'password', 'workspaceName'];
        if (Object.keys(input).some(key => !allowed.includes(key)))
            throw failure('cloud_owner_input_invalid');
    }
    if (options['--output']) {
        outputPath = external(options['--output'], config.dataDirectory);
        output = openSync(outputPath, 'wx', 0o600);
        if (!fstatSync(output).isFile())
            throw failure('cloud_owner_file_invalid');
    }
    // The P1-A root lease excludes a concurrently running Cloud Host. Offline password
    // changes therefore cannot create a second instance's independent KDF budget.
    runtime = openCloudRuntime();
    const identity = createOwnerMaintenance(runtime.database, keys);
    let result;
    if (command === 'provision')
        result = await identity.provisionOwner(input);
    if (command === 'reset')
        result = await identity.resetOwner(input);
    if (command === 'activate')
        result = identity.activateOwner(input);
    if (command === 'status')
        result = { accounts: runtime.database.prepare('SELECT status,COUNT(*) AS count FROM accounts GROUP BY status').all(), workspaces: runtime.database.prepare('SELECT COUNT(*) AS count FROM workspaces').get().count };
    if (output !== undefined) {
        writeFileSync(output, JSON.stringify(result, null, 2) + '\n');
        fsyncSync(output);
    }
    completed = true;
    console.log(JSON.stringify({ operation: command, success: true, ...(command === 'status' ? result : {}) }));
}
catch (cause) {
    console.error(JSON.stringify({ error: typeof cause.code === 'string' && /^(?:cloud_|identity_)/u.test(cause.code) ? cause.code : 'cloud_owner_operation_failed' }));
    process.exitCode = 1;
}
finally {
    runtime?.close();
    if (output !== undefined)
        closeSync(output);
    if (outputPath && !completed) {
        try {
            unlinkSync(outputPath);
        }
        catch { }
    }
}

