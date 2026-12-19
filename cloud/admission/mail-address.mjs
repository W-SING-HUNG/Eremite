function addressError(code) {
    return Object.assign(new Error(code), { code, status: 400 });
}

export function normalizeMailbox(value, { mode = 'synthetic' } = {}) {
    if (!['synthetic', 'production'].includes(mode) || typeof value !== 'string' || value !== value.trim() || value.length > 128) throw addressError('access_email_invalid');
    const email = value.toLowerCase();
    const parts = email.split('@');
    if (parts.length !== 2 || !/^[a-z0-9][a-z0-9._+-]{0,63}$/u.test(parts[0])
        || !parts[1].includes('.') || parts[1].split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(part))) {
        throw addressError(mode === 'synthetic' ? 'access_synthetic_email_required' : 'access_email_invalid');
    }
    if (mode === 'synthetic' && !parts[1].endsWith('.test')) throw addressError('access_synthetic_email_required');
    if (mode === 'production' && /\.(?:test|local|localhost|invalid|example)$/u.test(parts[1])) throw addressError('access_production_email_required');
    return email;
}

export const normalizeSyntheticEmail = value => normalizeMailbox(value);
