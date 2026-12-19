// Pure existing C10 policy. Authority callers must supply independently promoted rows.
const fail=(code,status=503)=>{throw Object.assign(new Error(code),{code,status});};
/** Eight six-hour snapshot periods, seven UTC days and four UTC weeks. */
export function planCloudBackupRetention(rows){
 if(!Array.isArray(rows)||rows.some(row=>!Number.isSafeInteger(row.data_as_of_ms)||typeof row.backup_id!=='string'||typeof row.id!=='string'))fail('backup_retention_inventory_invalid');
 const ordered=[...rows].sort((a,b)=>b.data_as_of_ms-a.data_as_of_ms||b.confirmed_at_ms-a.confirmed_at_ms||a.id.localeCompare(b.id)),points=[];for(const row of ordered)if(!points.some(point=>point.backup_id===row.backup_id))points.push(row);
 const kept=new Set();{const periods=new Set();for(const row of points){const period=Math.floor(row.data_as_of_ms/(6*3600000));if(periods.has(period))continue;if(periods.size>=8)break;periods.add(period);kept.add(row.backup_id);}}
 for(const [maximum,bucket]of [[7,time=>Math.floor(time/86400000)],[4,time=>Math.floor((Math.floor(time/86400000)+3)/7)]]){const seen=new Set();for(const row of points){const value=bucket(row.data_as_of_ms);if(seen.has(value))continue;if(seen.size>=maximum)break;seen.add(value);kept.add(row.backup_id);}}
 const newestTrusted=ordered.find(row=>row.trusted===1),protectedTrustedExportIds=newestTrusted?[newestTrusted.id]:[];
 const deleteExportIds=ordered.filter(row=>!kept.has(row.backup_id)&&newestTrusted&&row.data_as_of_ms<newestTrusted.data_as_of_ms&&row.id!==newestTrusted.id).map(row=>row.id).sort();
 return{keepExportIds:ordered.filter(row=>!deleteExportIds.includes(row.id)).map(row=>row.id),deleteExportIds,protectedTrustedExportIds,periods:8,daily:7,weekly:4,bucketTimezone:'UTC'};
}
