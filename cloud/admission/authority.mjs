// Admission's public synchronous port for Identity's atomic account transaction.
// Identity never directly reads or writes Admission's invitation rows.
const fail=()=>{throw Object.assign(new Error('capability_invalid'),{code:'capability_invalid',status:401});};
export function createInvitationAuthority(db,{now=Date.now}={}){
 return Object.freeze({
  inspect(tokenDigest){
   if(typeof tokenDigest!=='string'||!/^[a-f0-9]{64}$/u.test(tokenDigest))return null;
   return db.prepare("SELECT c.email,c.invitation_id FROM access_invitation_capabilities c JOIN access_invitations i ON i.id=c.invitation_id WHERE c.token_digest=? AND c.used_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>? AND i.status='issued' AND i.email=c.email").get(tokenDigest,now())??null;
  },
  consume(tokenDigest){
   if(!db.isTransaction)throw Object.assign(new Error('invitation_transaction_required'),{code:'invitation_transaction_required',status:503});
   const row=this.inspect(tokenDigest);if(!row)fail();
   if(db.prepare('UPDATE access_invitation_capabilities SET used_at=? WHERE token_digest=? AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?').run(now(),tokenDigest,now()).changes!==1)fail();
   if(db.prepare("UPDATE access_invitations SET status='accepted',revision=revision+1 WHERE id=? AND status='issued'").run(row.invitation_id).changes!==1)fail();
  }
 });
}
