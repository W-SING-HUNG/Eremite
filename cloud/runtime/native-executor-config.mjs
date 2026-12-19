import { readFileSync, realpathSync, lstatSync } from 'node:fs';
import path from 'node:path';

export function loadNativeReviewExecutor(filename,{dataRoot,publicOrigin}){
 if(filename===undefined)return undefined;
 const fail=()=>{throw Object.assign(new Error('native_review_executor_invalid'),{code:'native_review_executor_invalid'});};
 const root=path.dirname(dataRoot),expected=path.join(root,'credentials','native-tools.json');
 if(!/^https:\/\/localhost:[1-9][0-9]{0,4}$/u.test(publicOrigin??'')||path.resolve(dataRoot)!==path.join(root,'data')||filename!==expected)fail();
 function json(file){
  const stat=lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>4096||realpathSync(file)!==file||
    (process.platform!=='win32'&&(stat.mode&0o077)!==0))fail();
  try{return JSON.parse(readFileSync(file,'utf8'));}catch{fail();}
 }
 const marker=json(path.join(root,'.eremite-synthetic-review.json'));
 const value=json(expected);
 const uuid=entry=>typeof entry==='string'&&/^[0-9a-f]{8}-[0-9a-f-]{27}$/u.test(entry);
 if(marker.kind!=='eremite-cloud-synthetic-review'||!uuid(marker.reviewId)||value.reviewId!==marker.reviewId||
   (value.publicOrigin??'https://localhost:39445')!==publicOrigin||
   !uuid(value.workspaceId)||!uuid(value.userId)||typeof value.key!=='string'||!/^[A-Za-z0-9_-]{43}$/u.test(value.key))fail();
 return Object.freeze({userId:value.userId,workspaceId:value.workspaceId,key:value.key});
}
