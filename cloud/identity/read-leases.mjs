// In-process read capabilities, scoped to the actual Identity connection.
// They complement live database checks; they never mint authentication authority.
const connections=new WeakMap();
export function registerReadLease(database,context,onRevoke){
 let leases=connections.get(database);if(!leases){leases=new Set();connections.set(database,leases);}
 const lease={userId:context.userId,sessionId:context.sessionId,onRevoke};leases.add(lease);
 return()=>leases.delete(lease);
}
export function revokeReadLeases(database,{userId,sessionId}={}){
 const leases=connections.get(database);if(!leases)return;
 for(const lease of [...leases])if((userId===undefined||lease.userId===userId)&&(sessionId===undefined||lease.sessionId===sessionId)){
  leases.delete(lease);lease.onRevoke();
 }
}
export function settleReadLeases(database,isLive){
 const leases=connections.get(database);if(!leases)return;
 for(const lease of [...leases])if(!isLive(lease)){leases.delete(lease);lease.onRevoke();}
}
