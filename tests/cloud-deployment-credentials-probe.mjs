import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import {pathToFileURL} from 'node:url';
const [helper,artifact]=process.argv.slice(2),runtime=process.env.RUNTIME_DIRECTORY,source=process.env.CREDENTIALS_DIRECTORY;
const {prepareSystemdCredentials}=await import(pathToFileURL(helper));const {loadCloudKeyring}=await import(pathToFileURL(path.join(artifact,'cloud/runtime/secrets.mjs')));let checks=0;
const expect=(actual,expected)=>{assert.deepEqual(actual,expected);checks++;};const reject=(work,code)=>{assert.throws(work,error=>error.code===code);checks++;};
const original=new Map(['cloud-keys','proxy-token'].map(name=>[name,fs.readFileSync(path.join(source,name))]));
expect(process.getuid()!==0,true);expect(prepareSystemdCredentials().files,2);
for(const name of original.keys()){const filename=path.join(runtime,name);expect(fs.lstatSync(filename).mode&0o777,0o600);expect(fs.lstatSync(filename).nlink,1);expect(fs.readFileSync(filename).equals(original.get(name)),true);}
expect(prepareSystemdCredentials().files,2);expect(loadCloudKeyring(path.join(runtime,'cloud-keys'),{artifactRoot:artifact}).activeKeyId,'v1');
if((fs.lstatSync(path.join(source,'cloud-keys')).mode&0o077)!==0)reject(()=>loadCloudKeyring(path.join(source,'cloud-keys'),{artifactRoot:artifact}),'cloud_keys_invalid');else expect(loadCloudKeyring(path.join(source,'cloud-keys'),{artifactRoot:artifact}).activeKeyId,'v1');
fs.chmodSync(path.join(runtime,'proxy-token'),0o640);reject(()=>prepareSystemdCredentials(),'cloud_credential_target_invalid');fs.chmodSync(path.join(runtime,'proxy-token'),0o600);
fs.unlinkSync(path.join(runtime,'proxy-token'));fs.symlinkSync(path.join(source,'proxy-token'),path.join(runtime,'proxy-token'));reject(()=>prepareSystemdCredentials(),'cloud_credential_target_invalid');fs.unlinkSync(path.join(runtime,'proxy-token'));prepareSystemdCredentials();
fs.unlinkSync(path.join(runtime,'proxy-token'));fs.linkSync(path.join(runtime,'cloud-keys'),path.join(runtime,'proxy-token'));reject(()=>prepareSystemdCredentials(),'cloud_credential_target_invalid');fs.unlinkSync(path.join(runtime,'proxy-token'));prepareSystemdCredentials();
fs.chmodSync(runtime,0o755);reject(()=>prepareSystemdCredentials(),'cloud_credential_runtime_not_private_tmpfs');fs.chmodSync(runtime,0o700);
const foreign=path.join(runtime,'foreign');fs.writeFileSync(foreign,'preserve',{mode:0o600});reject(()=>prepareSystemdCredentials(),'cloud_credential_target_invalid');expect(fs.readFileSync(foreign,'utf8'),'preserve');fs.unlinkSync(foreign);
for(const name of original.keys())expect(fs.readFileSync(path.join(source,name)).equals(original.get(name)),true);
console.log(JSON.stringify({event:'cloud_systemd_credentials_pass',checks,uid:process.getuid(),actualSystemdCredentialFiles:true,strictLoaderUnchanged:true,sourceBytesUnchanged:true,privateTmpfs:true,secretValuesLogged:false}));
