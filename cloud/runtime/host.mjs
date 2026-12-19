import { createIdentity } from '../identity/identity.mjs';
import { createAccountAdministration } from '../identity/access.mjs';
import { createAdmission } from '../admission/service.mjs';
const key = Symbol.for('eremite.cloud.host.v1');
let services;
export function getCloudHost() {
    const state = globalThis[key];
    if (!state || state.target !== 'cloud')
        throw Object.assign(new Error('cloud_host_unavailable'), { code: 'cloud_host_unavailable' });
    if (!services || services.state !== state) {
        const database = state.runtime.database;
        let identity, admission, accounts;
        const getIdentity = () => identity ??= createIdentity(database, state.keyring, { mailTarget: state.mailPolicy?.deliveryTarget });
        // Only a deliberately constructed synthetic harness supplies this policy.
        // Normal Host startup supplies none: intake is closed; no mail sender exists.
        // Rendering public static pages must not read Identity/schema tables or
        // alter SQLite SHM read marks. Owner services are created only on use.
        services = Object.freeze({ state, database, http: state.http,
            get identity() { return getIdentity(); },
            get admission() { return admission ??= createAdmission(database, state.keyring, { identity: getIdentity(), policy: state.admissionPolicy ?? {} }); },
            get accounts() { return accounts ??= createAccountAdministration(database, getIdentity()); },
        });
    }
    return services;
}
