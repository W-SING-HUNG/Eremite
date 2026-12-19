// Synthetic review fixture only. This is not the production Caddy composition.
import https from 'node:https';
import http from 'node:http';
import { isIP } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { cloudNodeVersion } from './cloud-start.mjs';
const fail = code => { throw Object.assign(new Error(code), { code }); };
const hopByHop = new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);
function connectionNames(headers) { const value = headers.connection; return new Set((Array.isArray(value) ? value.join(',') : value ?? '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean)); }
function forwardingHeader(name) { return name === 'forwarded' || name === 'via' || name.startsWith('x-forwarded-') || name === 'x-eremite-proxy-token' || /(?:^|[-_])(?:ip|ipv4|ipv6|forwarded|proxy|remote|real|client)(?:[-_]|$)/u.test(name); }
function sourceIp(socket) {
  let value = socket.remoteAddress;
  if (typeof value !== 'string') fail('review_proxy_source_invalid');
  if (value.startsWith('::ffff:') && isIP(value.slice(7)) === 4) value = value.slice(7);
  if (isIP(value) === 4 && value.startsWith('127.')) return value;
  if (value === '::1') return value;
  fail('review_proxy_source_invalid');
}
function requestHeaders(request, origin, token) {
  const excluded = connectionNames(request.headers); const result = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || hopByHop.has(name) || excluded.has(name) || name === 'host') continue;
    // This is a release compatibility value, not a client address or authority.
    if (name === 'x-eremite-client-release' && typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)) {
      result[name] = value;
      continue;
    }
    if (!forwardingHeader(name)) result[name] = value;
  }
  Object.assign(result, { host:origin.host, 'x-forwarded-host':origin.host, 'x-forwarded-proto':'https', 'x-forwarded-port':origin.port || '443', 'x-forwarded-for':sourceIp(request.socket), 'x-eremite-proxy-token':token });
  return result;
}
function responseHeaders(headers) {
  const excluded = connectionNames(headers); const result = {};
  for (const [name,value] of Object.entries(headers)) if (value !== undefined && !hopByHop.has(name) && !excluded.has(name)) result[name] = value;
  result['cache-control'] = 'no-store, private'; result.pragma = 'no-cache'; return result;
}
function reject(response,status,code) {
  if (response.destroyed) return;
  if (response.headersSent) { response.destroy(); return; }
  response.writeHead(status, { 'Content-Type':'application/json', 'Cache-Control':'no-store, private', Connection:'close' }); response.end(JSON.stringify({code}));
}
/** Fixed loopback destination; requests and responses stream with Node backpressure. */
export function createReviewProxy({publicOrigin,cloudPort,proxyToken,key,cert}) {
  const origin = new URL(publicOrigin);
  if (origin.protocol !== 'https:' || origin.hostname !== 'localhost' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || publicOrigin !== origin.origin || !Number.isSafeInteger(cloudPort) || cloudPort < 1 || cloudPort > 65535 || !/^[0-9a-f]{64}$/u.test(proxyToken)) fail('review_proxy_configuration_invalid');
  const server = https.createServer({key,cert,minVersion:'TLSv1.2',maxHeaderSize:16384}, (request,response) => {
    if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.length > 8192 || /[\u0000-\u0020\u007f]/u.test(request.url)) { reject(response,400,'review_proxy_request_invalid'); request.resume(); return; }
    let headers; try { headers = requestHeaders(request,origin,proxyToken); } catch { reject(response,403,'review_proxy_source_invalid'); request.resume(); return; }
    let finished = false;
    const upstream = http.request({hostname:'127.0.0.1',port:cloudPort,path:request.url,method:request.method,headers,agent:false});
    const timer = setTimeout(() => { upstream.destroy(); reject(response,504,'review_proxy_timeout'); request.destroy(); },30000); timer.unref();
    function settle() { if (!finished) { finished = true; clearTimeout(timer); } }
    upstream.setTimeout(15000, () => { upstream.destroy(); reject(response,504,'review_proxy_timeout'); });
    request.once('aborted', () => upstream.destroy()); request.once('error', () => upstream.destroy());
    response.once('close', () => { if (!response.writableFinished) upstream.destroy(); settle(); });
    upstream.once('error', () => { reject(response,502,'review_upstream_unavailable'); settle(); });
    upstream.once('response', incoming => { response.writeHead(incoming.statusCode ?? 502,responseHeaders(incoming.headers)); incoming.once('aborted', () => response.destroy()); incoming.once('error', () => response.destroy()); incoming.once('end',settle); incoming.pipe(response); });
    request.pipe(upstream);
  });
  server.headersTimeout=10000; server.requestTimeout=15000; server.keepAliveTimeout=5000; server.maxRequestsPerSocket=100; server.maxHeadersCount=60;
  server.setTimeout(30000,socket => socket.destroy()); server.on('clientError',(_failure,socket) => socket.destroy()); server.on('connect',(_request,socket) => socket.destroy()); server.on('upgrade',(_request,socket) => socket.destroy()); return server;
}
async function main() {
  if (process.versions.node !== cloudNodeVersion) fail('review_node_version_required');
  if (process.argv.length !== 4 || process.argv[2] !== '--config') fail('review_proxy_command_invalid');
  const {loadReviewConfiguration}=await import('./cloud-review.mjs'); const config=loadReviewConfiguration(path.dirname(path.resolve(process.argv[3])));
  if (path.resolve(process.argv[3]) !== config.configurationFile) fail('review_configuration_invalid');
  const proxy=createReviewProxy({publicOrigin:config.publicOrigin,cloudPort:config.cloudPort,proxyToken:readFileSync(config.proxyTokenFile,'utf8'),key:readFileSync(config.serverKeyFile),cert:readFileSync(config.serverCertificateFile)});
  await new Promise((resolve,rejectListen) => { proxy.once('error',rejectListen); proxy.listen(config.httpsPort,'127.0.0.1',resolve); });
  console.log(JSON.stringify({event:'review_https_ready',origin:config.publicOrigin}));
  let closing=false; const close=() => { if(closing)return; closing=true; proxy.close(() => process.exit(0)); const timer=setTimeout(() => {proxy.closeAllConnections();process.exit(0);},5000);timer.unref();}; process.once('SIGINT',close);process.once('SIGTERM',close);
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) main().catch(failure => {console.error(JSON.stringify({error:/^review_[a-z0-9_]+$/u.test(failure.code ?? '')?failure.code:'review_proxy_failed'}));process.exitCode=1;});
