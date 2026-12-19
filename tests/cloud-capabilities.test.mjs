import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "eremite-cloud-capabilities-"));
const local = path.join(root, "local");
fs.mkdirSync(local);
fs.writeFileSync(path.join(local, "app.sqlite"), "SYNTHETIC LOCAL DATABASE");
fs.mkdirSync(path.join(local, "files"));
fs.writeFileSync(path.join(local, "files", "sentinel"), "SYNTHETIC ORIGINAL");
function inventory(directory) {
  return fs.readdirSync(directory, {withFileTypes:true}).flatMap(entry => {
    const filename=path.join(directory,entry.name);
    return entry.isDirectory()?inventory(filename):[[path.relative(root,filename),fs.readFileSync(filename).toString("hex")]];
  }).sort((a,b)=>a[0].localeCompare(b[0]));
}
const baseline=inventory(local);
const baseEnv={...process.env,EREMITE_DATA_DIR:local};
for(const key of Object.keys(baseEnv)) if(key.startsWith("EREMITE_AI_")||["NODE_OPTIONS","NODE_PATH","EREMITE_DATASET_ID","EREMITE_PROTECTED_LOCAL_ROOTS"].includes(key))delete baseEnv[key];
const modules=[
"@/platform/db/database","@/platform/files/service","@/platform/files/writer-lease","@/platform/backup/service",
"@/platform/secrets/store","@/platform/external-tools/request-runner","@/modules/automations/registry","@/modules/automations/service",
"@/modules/automations/tools/file-converter/runtime","@/modules/automations/tools/file-converter/availability",
"@/modules/automations/tools/file-converter/dependencies","@/modules/automations/tools/file-converter/host-adapter",
"@/modules/automations/tools/pdf-tools/runtime","@/modules/automations/tools/pdf-tools/availability",
"@/modules/automations/tools/pdf-tools/host-adapter","@/modules/ai/runtime","@/modules/ai/provider","@/modules/ai/config",
"@/modules/ai/provider-settings.server","@/modules/ai/provider-probe.server","@/modules/ai/service.server"
];
let scenarios=0;
try {
 for(const name of modules){
  const script=[
'import assert from "node:assert/strict";import fs from "node:fs";import cp from "node:child_process";',
'import {createRequire,syncBuiltinESMExports} from "node:module";',
'const sqlite=createRequire(import.meta.url)("node:sqlite");const observed=[];',
'const localRoot=process.env.EREMITE_DATA_DIR;const isLocal=p=>typeof p==="string"&&(p===localRoot||p.startsWith(localRoot+"/")||p.startsWith(localRoot+"\\\\") );',
'for(const api of [fs,fs.promises])for(const n of ["readFile","readFileSync","createReadStream"]){if(!api[n])continue;const original=api[n];api[n]=(...args)=>{if(isLocal(String(args[0]))) {observed.push("local_body_read");throw Error("forbidden_local_read");}return original(...args);};}',
'for(const api of [fs,fs.promises])for(const n of ["open","openSync"]){if(!api[n])continue;const original=api[n];api[n]=(...args)=>{const flags=args[1];if(isLocal(String(args[0]))||typeof flags==="string"&&/[wa+]/u.test(flags)||typeof flags==="number"&&(flags&3)!==0){observed.push("open");throw Error("forbidden_open");}return original(...args);};}',
'for(const n of ["createWriteStream","truncateSync","linkSync","symlinkSync"])fs[n]=(...args)=>{observed.push(n);throw Error("forbidden_write");};',
'for(const n of ["truncate","link","symlink"])fs.promises[n]=(...args)=>{observed.push(n);throw Error("forbidden_write");};',
'const deny=name=>(...args)=>{observed.push(name);throw Error("forbidden_side_effect:"+name)};',
'for(const n of ["mkdirSync","writeFileSync","renameSync","unlinkSync","rmSync","copyFileSync"])fs[n]=deny(n);',
'for(const n of ["mkdir","writeFile","rename","unlink","rm","copyFile","mkdtemp"])fs.promises[n]=deny(n);',
'for(const n of ["spawn","spawnSync","exec","execSync","execFile","execFileSync"])cp[n]=deny(n);',
'sqlite.DatabaseSync=new Proxy(sqlite.DatabaseSync,{construct:deny("DatabaseSync")});globalThis.fetch=deny("fetch");syncBuiltinESMExports();',
'await assert.rejects(import('+JSON.stringify(name)+'),e=>e.code==="capability_disabled");assert.deepEqual(observed,[]);console.log("DENIED before effects");'
].join("\n");
  const r=spawnSync(process.execPath,["--import","./tests/register-typescript-loader.mjs","--input-type=module","-e",script],{
   cwd:process.cwd(),env:{...baseEnv,EREMITE_RUNTIME_TARGET:"cloud"},encoding:"utf8",timeout:30000});
  assert.equal(r.status,0,name+": "+r.stderr+"\n"+r.stdout);assert.match(r.stdout,/DENIED before/);scenarios++;
 }
 for(const command of ["scripts/run-next.mjs","scripts/file-maintenance.mjs"]){
  const r=spawnSync(process.execPath,["--import","./tests/register-typescript-loader.mjs",command,"start"],{env:{...baseEnv,EREMITE_RUNTIME_TARGET:"cloud"},encoding:"utf8",timeout:30000});
  assert.notEqual(r.status,0);assert.match(r.stderr,/capability_disabled/);scenarios++;
 }
 for(const item of [".eremite-root.json","cloud.sqlite","cloud.sqlite-wal","cloud.sqlite-shm","files/workspaces",
 ".eremite-cloud-lease.json",".eremite-cloud-gate.json",".eremite-cloud-recovery"]){
  const directory=path.join(root,"reverse-"+scenarios);fs.mkdirSync(directory);
  const filename=path.join(directory,item);fs.mkdirSync(path.dirname(filename),{recursive:true});
  if(item==="files/workspaces"||item===".eremite-cloud-recovery")fs.mkdirSync(filename);else fs.writeFileSync(filename,"SYNTHETIC CLOUD");
  const before=inventory(directory);
  for(const explicit of [false,true]){
   const env={...baseEnv,EREMITE_DATA_DIR:directory};if(explicit)env.EREMITE_RUNTIME_TARGET="local";else delete env.EREMITE_RUNTIME_TARGET;
   const r=spawnSync(process.execPath,["scripts/run-next.mjs","start"],{env,encoding:"utf8",timeout:30000});
   assert.notEqual(r.status,0);assert.match(r.stderr,/local_cloud_root_rejected/);assert.deepEqual(inventory(directory),before);scenarios++;
  }
 }
 for(const extra of [{EREMITE_RUNTIME_TARGET:"typo"},{EREMITE_RUNTIME_TARGET:"local",EREMITE_DATASET_ID:"leftover-cloud-config"}]){
  const r=spawnSync(process.execPath,["scripts/run-next.mjs","start"],{env:{...baseEnv,...extra},encoding:"utf8",timeout:30000});
  assert.notEqual(r.status,0);assert.match(r.stderr,/runtime_target_invalid|local_cloud_configuration_conflict/);scenarios++;
 }
 assert.deepEqual(inventory(local),baseline);
 const r=spawnSync(process.execPath,["--import","./tests/register-typescript-loader.mjs","--input-type=module","-e",'const db=await import("@/platform/db/database");console.log(db.dataDirectory);'],{env:{...baseEnv,EREMITE_RUNTIME_TARGET:"local"},encoding:"utf8",timeout:30000});
 assert.equal(r.status,0,r.stderr);assert.deepEqual(inventory(local),baseline);
 console.log("Cloud capability/reverse-root protection PASS: "+scenarios+" rejected scenarios; SQLite "+process.versions.sqlite);

 const fixture=path.join(root,"default-local-fixture");
 for(const name of ["src/platform/db/database.ts","src/platform/runtime/target.mjs","src/platform/shared/normalization.ts","src/platform/shared/normalization-rules.mjs","src/platform/shared/ids.ts"]){
  const dest=path.join(fixture,name);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.copyFileSync(path.join(process.cwd(),name),dest);
 }
 fs.cpSync(path.join(process.cwd(),"db/migrations"),path.join(fixture,"db/migrations"),{recursive:true});
 const loaderUrl=new URL("./typescript-loader.mjs",import.meta.url).href;
 const localCode='import {register} from "node:module";register('+JSON.stringify(loaderUrl)+',import.meta.url);const api=await import("@/platform/db/database");const db=api.db();if(db.prepare("SELECT count(*) AS n FROM schema_migrations").get().n!==15)throw Error("migration count");if(!db.prepare("PRAGMA foreign_keys").get().foreign_keys)throw Error("FK");console.log(api.dataDirectory);db.close();';
 const localEnv={...baseEnv};delete localEnv.EREMITE_RUNTIME_TARGET;delete localEnv.EREMITE_DATA_DIR;
 for(let repeat=0;repeat<2;repeat++){
  const result=spawnSync(process.execPath,["--input-type=module","-e",localCode],{cwd:fixture,env:localEnv,encoding:"utf8",timeout:30000});
  assert.equal(result.status,0,result.stderr);assert.ok(result.stdout.includes(path.join(fixture,"data")));
 }
 assert.deepEqual(fs.readdirSync(path.join(fixture,"data")).sort(),["app.sqlite","backups","files"]);
 const legacy=path.join(root,"legacy-local");fs.mkdirSync(legacy);
 const sqlite=await import("node:sqlite"),crypto=await import("node:crypto");
 const old=new sqlite.DatabaseSync(path.join(legacy,"app.sqlite"));const first=fs.readFileSync(path.join(fixture,"db/migrations/0001_initial.sql"),"utf8");
 old.exec(first);old.exec("CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,checksum TEXT NOT NULL,applied_at TEXT NOT NULL) STRICT;");
 old.prepare("INSERT INTO schema_migrations VALUES(?,?,?)").run("0001_initial.sql",crypto.createHash("sha256").update(first).digest("hex"),"2026-01-01");
 old.prepare("INSERT INTO app_settings VALUES(?,?,?)").run("synthetic-legacy","preserve-me","2026-01-01");old.close();
 for(let repeat=0;repeat<2;repeat++){
  const result=spawnSync(process.execPath,["--input-type=module","-e",localCode],{cwd:fixture,env:{...localEnv,EREMITE_RUNTIME_TARGET:"local",EREMITE_DATA_DIR:legacy},encoding:"utf8",timeout:30000});
  assert.equal(result.status,0,result.stderr);
 }
 const upgraded=new sqlite.DatabaseSync(path.join(legacy,"app.sqlite"),{readOnly:true});
 assert.equal(upgraded.prepare("SELECT value FROM app_settings WHERE key='synthetic-legacy'").get().value,"preserve-me");upgraded.close();
 const lateSelectionCode = 'import {register} from "node:module";register('+JSON.stringify(loaderUrl)+',import.meta.url);await import("@/modules/ai/config");process.env.EREMITE_DATA_DIR='+JSON.stringify(legacy)+';const api=await import("@/platform/db/database");if(api.dataDirectory!==process.env.EREMITE_DATA_DIR)throw Error("Local path frozen before database import");api.db().close();';
 const lateSelection=spawnSync(process.execPath,["--input-type=module","-e",lateSelectionCode],{cwd:process.cwd(),env:{...localEnv,EREMITE_DATA_DIR:path.join(root,"unused-initial-root")},encoding:"utf8",timeout:30000});
 assert.equal(lateSelection.status,0,lateSelection.stderr);
 assert.equal(fs.existsSync(path.join(root,"unused-initial-root")),false);
 assert.equal(fs.readdirSync(path.join(legacy,"backups")).length,1,"one verified pre-migration backup; no repeat upgrade");
 console.log("Local compatibility PASS: default unmarked layout, explicit Local, 0001-to-0013 startup upgrade, legacy value preservation, pre-migration backup, repeat startup.");

}finally{
 assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));
 fs.rmSync(root,{recursive:true,force:true});
}
