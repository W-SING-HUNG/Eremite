// Sandbox-only test bootstrap; product code never imports this module.
// Windows may rewrite TEMP before Node starts, so choose the explicit disposable
// sibling root after startup. No machine/user environment is modified.
import {mkdirSync,realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const explicit=process.env.EREMITE_TEST_TMPDIR;
const root=path.resolve(explicit??fileURLToPath(new URL('../../synthetic/',import.meta.url)));
if(explicit){if(root!=='D:\\ep3-syn')throw Error('invalid explicit synthetic root');}
else if(path.basename(root)!=='synthetic'||!['eremite-cloud-p2','eremite-cloud-integrated'].includes(path.basename(path.dirname(root))))throw Error('invalid P2 synthetic root');
mkdirSync(root,{recursive:true});
process.env.TEMP=realpathSync(root);process.env.TMP=process.env.TEMP;
