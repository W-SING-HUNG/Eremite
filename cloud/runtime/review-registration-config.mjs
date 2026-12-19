import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, readFileSync } from 'node:fs';
import path from 'node:path';

const kind = 'eremite-cloud-synthetic-review';
const markerName = '.eremite-synthetic-review.json';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = () => Object.assign(new Error('cloud_review_registration_invalid'), { code: 'cloud_review_registration_invalid' });

function readPrivate(filename) {
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || realpathSync(filename) !== filename || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) throw fail();
    const bytes = readFileSync(filename);
    return { bytes, value: JSON.parse(bytes.toString('utf8')) };
}

/** Admission may only be opened by an explicit synthetic, loopback Review parent. */
export function loadReviewRegistration(filename, { dataRoot, datasetId, publicOrigin, connected }) {
    if (filename === undefined) return undefined;
    try {
        const root = path.dirname(dataRoot);
        if (connected !== true || !path.isAbsolute(dataRoot) || !uuid.test(datasetId)
            || dataRoot !== path.join(root, 'data') || filename !== path.join(root, markerName)
            || !/^https:\/\/localhost:[1-9][0-9]{0,4}$/u.test(publicOrigin)) throw fail();
        const marker = readPrivate(filename);
        const config = readPrivate(path.join(root, 'review.json'));
        const { value: integrity } = readPrivate(path.join(root, 'credentials', 'integrity.json'));
        if (marker.value.formatVersion !== 1 || marker.value.kind !== kind || !uuid.test(marker.value.reviewId)
            || config.value.formatVersion !== 1 || config.value.kind !== kind || config.value.reviewId !== marker.value.reviewId
            || config.value.createdAt !== marker.value.createdAt || config.value.datasetId !== datasetId || config.value.root !== root
            || config.value.dataDirectory !== dataRoot || config.value.publicOrigin !== publicOrigin
            || integrity.formatVersion !== 1 || integrity.reviewId !== marker.value.reviewId
            || integrity.markerSha256 !== digest(marker.bytes) || integrity.configurationSha256 !== digest(config.bytes)) throw fail();
        return Object.freeze({ mode: 'synthetic', registrationEnabled: true, policyVersion: 'synthetic-v1' });
    } catch {
        throw fail();
    }
}
