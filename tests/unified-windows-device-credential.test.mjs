import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync,readFileSync,mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sealWindowsDeviceCredential,openWindowsDeviceCredential } from '../cloud/sync/windows-device-credential.mjs';

if(process.platform!=='win32'){
  console.log(JSON.stringify({test:'windows-dpapi-workspace-binding',skipped:'Windows required'}));
  process.exit(0);
}
const root=mkdtempSync(path.join(tmpdir(),'eremite-dpapi-device-'));
const scope={accountId:randomUUID(),workspaceId:randomUUID(),deviceId:randomUUID(),serverOrigin:'https://localhost:39443'};
const file=path.join(root,'encrypted-device-credential');
const value={cookie:'Synthetic DPAPI credential witness',release:'d'.repeat(64),csrfToken:randomUUID()};
let checks=0;
try{
  const start=performance.now();
  const sealed=sealWindowsDeviceCredential(value,scope);
  const sealMs=Math.round(performance.now()-start);
  writeFileSync(file,sealed,{flag:'wx'});
  assert.ok(!readFileSync(file).includes(Buffer.from(value.cookie)));checks++;
  assert.deepEqual(openWindowsDeviceCredential(readFileSync(file,'utf8'),scope),value);checks++;
  const scopeDenied=error=>{
    assert.equal(error.code,'native_credential_store_failed');
    assert.equal(error.dpapiDiagnostic?.operation,'unseal');
    assert.equal(error.dpapiDiagnostic.status,1);
    assert.equal(error.dpapiDiagnostic.timedOut,false);
    assert.equal(error.dpapiDiagnostic.stage,'protect');
    const diagnostic=JSON.stringify(error.dpapiDiagnostic);
    assert.ok(!diagnostic.includes(sealed)&&!diagnostic.includes(value.cookie)&&!diagnostic.includes(value.csrfToken));
    return true;
  };
  for(const key of ['accountId','workspaceId','deviceId']){
    assert.throws(()=>openWindowsDeviceCredential(sealed,{...scope,[key]:randomUUID()}),scopeDenied);
    checks++;
  }
  assert.throws(()=>openWindowsDeviceCredential(sealed,{...scope,serverOrigin:'https://localhost:39444'}),scopeDenied);checks++;
  console.log(JSON.stringify({test:'windows-dpapi-workspace-binding',checks,os:'win32',nativeDpapi:true,syntheticOnly:true,sealMs}));
}finally{
  assert.equal(path.dirname(root),tmpdir());
  assert.ok(path.basename(root).startsWith('eremite-dpapi-device-'));
  rmSync(root,{recursive:true,force:true});
}
