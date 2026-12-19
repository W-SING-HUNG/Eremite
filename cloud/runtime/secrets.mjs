import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
const fail = () => { throw Object.assign(new Error('cloud_keys_invalid'), { code: 'cloud_keys_invalid' }); };
export function loadCloudKeyring(filename, { dataRoot, artifactRoot } = {}) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename))
        fail();
    const absolute = path.resolve(filename);
    try {
        for (let current = absolute;; current = path.dirname(current)) {
            if (lstatSync(current).isSymbolicLink())
                fail();
            if (path.dirname(current) === current)
                break;
        }
        const info = lstatSync(absolute);
        if (!info.isFile() || info.nlink !== 1 || info.size > 4096 || realpathSync(absolute) !== absolute)
            fail();
        for (const protectedRoot of [dataRoot, artifactRoot].filter(Boolean)) {
            const relative = path.relative(path.resolve(protectedRoot), absolute);
            if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)))
                fail();
        }
        if (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
            fail();
        const record = JSON.parse(readFileSync(absolute, 'utf8'));
        if (Object.keys(record).sort().join(',') !== 'activeKeyId,keys' || !/^[a-zA-Z0-9_-]{1,40}$/u.test(record.activeKeyId) || !record.keys || typeof record.keys !== 'object' || Array.isArray(record.keys))
            fail();
        const entries = Object.entries(record.keys);
        if (entries.length < 1 || entries.length > 8 || entries.some(([id, key]) => !/^[a-zA-Z0-9_-]{1,40}$/u.test(id) || typeof key !== 'string' || !/^[0-9a-f]{64}$/u.test(key)) || !Object.hasOwn(record.keys, record.activeKeyId))
            fail();
        return { activeKeyId: record.activeKeyId, keys: new Map(entries.map(([id, key]) => [id, Buffer.from(key, 'hex')])) };
    }
    catch {
        fail();
    }
}
