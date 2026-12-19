/** Invalidate sync authority alongside the owning identity transaction. */
export function revokeAccountSyncDevices(database, { userId, workspaceId, revokedAt }) {
    if (!database.isTransaction) throw new Error('sync_device_transaction_required');
    database.prepare(`UPDATE workspace_sync_devices SET revoked_at=?
        WHERE user_id=? AND workspace_id=? AND revoked_at IS NULL`).run(new Date(revokedAt).toISOString(), userId, workspaceId);
}
