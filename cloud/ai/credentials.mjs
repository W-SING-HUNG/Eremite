import { isIP } from 'node:net';
import { lstatSync, openSync, closeSync, fstatSync, readFileSync, realpathSync, constants } from 'node:fs';
import path from 'node:path';
import { readWindowsPrivateFile } from '../runtime/windows-private-file.mjs';

const fail = () => { throw Object.assign(new Error('cloud_ai_credentials_invalid'), { code:'cloud_ai_credentials_invalid' }); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function safeManagedProviderURL(input) {
  if (typeof input !== 'string' || input.length > 1024) return null;
  let url;
  try { url = new URL(input); } catch { return null; }
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port ||
      isIP(host) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(host) ||
      /\.(?:localhost|local|internal|test|invalid|example)$/u.test(host)) return null;
  return url.href.replace(/\/$/u,'');
}

function readProtectedFile(absolute) {
  if (process.platform === 'win32') return readWindowsPrivateFile(absolute);
  let fd;
  try {
    for (let directory=path.dirname(absolute);;directory=path.dirname(directory)) {
      const record=lstatSync(directory);
      if (!record.isDirectory() || record.isSymbolicLink() || (record.mode & 0o022)) fail();
      if (path.dirname(directory)===directory) break;
    }
    fd=openSync(absolute,constants.O_RDONLY|constants.O_NOFOLLOW);
    const info=fstatSync(fd), owner=process.getuid();
    if (!info.isFile() || (info.uid!==owner&&info.uid!==0) || info.nlink!==1 || (info.mode&0o077) || info.size>65536) fail();
    return readFileSync(fd);
  } finally { if(fd!==undefined)closeSync(fd); }
}

/** Read only at service startup. The credential never enters a browser bundle. */
export function loadWorkspaceAiProviders(filename, { dataRoot,artifactRoot }) {
  if (filename === undefined) return null;
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) fail();
  const absolute = path.resolve(filename);
  try {
    if (realpathSync(absolute) !== absolute) fail();
    for (const protectedRoot of [dataRoot,artifactRoot]) {
      const relative=path.relative(realpathSync(protectedRoot),absolute);
      if (relative==='' || (!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep))) fail();
    }
    const bytes = readProtectedFile(absolute);
    let record;
    try { record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    finally { bytes.fill(0); }
    const {workspaces,formatVersion,...other}=record;
    if (formatVersion!==1 || Object.keys(other).length || !Array.isArray(workspaces) || workspaces.length>128) fail();
    const providers=new Map();
    for (const raw of workspaces) {
      if (!raw || Object.keys(raw).sort().join(',')!=='apiKey,baseURL,model,workspaceId' ||
          typeof raw.workspaceId!=='string'||!uuid.test(raw.workspaceId)||providers.has(raw.workspaceId) ||
          typeof raw.apiKey!=='string'||raw.apiKey.length<1||raw.apiKey.length>4096||/[\r\n]/u.test(raw.apiKey) ||
          typeof raw.model!=='string'||!raw.model.trim()||raw.model.length>200||/[\r\n]/u.test(raw.model)) fail();
      const baseURL=safeManagedProviderURL(raw.baseURL);
      if (!baseURL) fail();
      providers.set(raw.workspaceId,Object.freeze({baseURL,apiKey:raw.apiKey,model:raw.model}));
    }
    return workspaceId=>providers.get(workspaceId)??null;
  } catch { fail(); }
}
