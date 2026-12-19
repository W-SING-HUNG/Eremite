import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';import {createRequire} from 'node:module';
const require=createRequire(new URL('../cloud/package.json',import.meta.url)),{parse}=require('next/dist/compiled/acorn');
const source=fs.readFileSync(new URL('../cloud/web/client.js',import.meta.url),'utf8');
const program=parse(source,{ecmaVersion:'latest',sourceType:'script'});
const functions=['setAuthLocale','activateLifecycle'].map(name=>{
 const fn=program.body.find(node=>node.type==='FunctionDeclaration'&&node.id.name===name);assert.ok(fn);return source.slice(fn.start,fn.end);
});
let checks=0;
for(const mode of ['dirty','transfer','clean','complete']){
 const redirects=[],messages=[],nodes={};const context=vm.createContext({document:{documentElement:{dataset:{eremiteLifecycle:'1'}},querySelectorAll:()=>[]},state:{dirty:mode==='dirty'},activeFileTransfers:new Set(mode==='transfer'?[1]:[]),$:id=>nodes[id]??={hidden:true},request:async url=>url.endsWith('preferences')?{locale:'en'}:{completed:mode==='complete',skipped:false},window:{location:{assign:url=>redirects.push(url)}},note:message=>messages.push(message)});
 vm.runInContext(functions.join('\n')+'\n;globalThis.check=activateLifecycle;',context);
 const result=await context.check();assert.equal(result,mode!=='clean');checks++;
 assert.equal(context.document.documentElement.dataset.authLocale,'en');checks++;
 assert.deepEqual(redirects,mode==='clean'?['/onboarding']:[]);checks++;
 if(['dirty','transfer'].includes(mode)){assert.equal(messages.length,1);checks++;}
}
console.log(JSON.stringify({test:'P3 real client lifecycle navigation function',checks,preservesDirtyInputs:true,preservesTransfers:true,browserAcceptance:false}));
