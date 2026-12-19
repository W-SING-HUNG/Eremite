import { assertCloudContext } from './identity.mjs';
import { enqueueAccountNotice } from '../admission/mail.mjs';
import { withWorkspaceTransaction } from '../runtime/workspace.mjs';

export function readExportAccount(database, identity, context) {
  assertCloudContext(context, database);
  const profile = database.prepare(`SELECT a.login,c.email,a.created_at AS createdAt
    FROM accounts a LEFT JOIN identity_account_contacts c ON c.user_id=a.id WHERE a.id=?`).get(context.userId);
  return {
    account: { id: context.userId, ...profile, preferences: identity.readPreferences(context) },
    workspace: { id: context.workspaceId, ...identity.readOnboarding(context) },
  };
}

export function recordCompletedExport(host, context, { account }) {
  const { database, state } = host;
  const target = state.mailPolicy?.deliveryTarget === 'provider' ? 'provider' : 'synthetic';
  if (!account.email || (target === 'synthetic' && (state.admissionPolicy?.mode !== 'synthetic' || !account.email.endsWith('.test')))) return;
  state.runtime.assertWritesAllowed();
  withWorkspaceTransaction(database, context, () => {
    enqueueAccountNotice(database, state.keyring, { userId: context.userId, email: account.email, locale: account.preferences.locale,
      template: 'data_export', now: Date.now(), deliveryTarget: target });
  });
}
