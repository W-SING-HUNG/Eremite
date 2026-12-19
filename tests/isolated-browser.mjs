// Keep the Windows Host under test. Only the renderer and its disposable profile
// live inside Linux. No Windows browser executable or fallback is permitted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

function linuxPath(file) {
  const absolute = realpathSync(file);
  assert.match(absolute, /^[A-Za-z]:\\/);
  return '/mnt/' + absolute[0].toLowerCase() + absolute.slice(2).replaceAll('\\', '/');
}

// A read can contain several frames. Closing the relay in one callback must
// also discard any remaining frames in that read, including late accepts.
export function readBridgeFrames(input, receive) {
  const lines = createInterface({ input });
  const onLine = line => receive(JSON.parse(line));
  lines.on('line', onLine);
  return () => {
    lines.off('line', onLine);
    lines.close();
    input.resume();
  };
}

export function launchIsolatedBrowser(temporary, certificatePin, { interactive = false } = {}) {
  assert.equal(process.platform, 'win32', 'The unified fixture uses a Windows Host with WSL2.');
  const distro = process.env.EREMITE_BROWSER_WSL_DISTRO;
  assert.match(distro ?? '', /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'Configure the isolated WSL2 test distribution. Windows browsers are not supported.');
  assert.match(path.basename(temporary), /^eremite-unified-browser-[a-zA-Z0-9]+$/);
  const exchange = path.join(temporary, 'exchange');
  mkdirSync(exchange);
  const bridge = fileURLToPath(new URL('./isolated-chrome.py', import.meta.url));
  const tools = '/var/tmp/eremite-cft-159';
  // Only an explicit, human-operated sample session gets a graphics socket.
  const display = interactive ? [
    '--ro-bind', '/mnt/wslg/runtime-dir/wayland-0', '/run/eremite/wayland-0',
    '--setenv', 'WAYLAND_DISPLAY', '/run/eremite/wayland-0',
  ] : [];
  const child = spawn(path.join(process.env.SystemRoot, 'System32', 'wsl.exe'), [
    '-d', distro, '--user', 'nobody', '--cd', '/', '--exec', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin',
    '/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session',
    '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind', '/usr/lib64', '/usr/lib64',
    '--ro-bind', '/usr/share', '/usr/share', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', '/usr/bin/python3', '/usr/bin/python3', '--ro-bind', '/usr/bin/dash', '/usr/bin/sh',
    '--ro-bind', tools + '/xvfb/usr/bin/xkbcomp', '/usr/bin/xkbcomp',
    '--ro-bind', tools + '/xvfb/usr/bin/Xvfb', '/usr/bin/Xvfb',
    '--ro-bind', tools + '/xvfb/usr/lib/x86_64-linux-gnu', '/xlibs',
    '--symlink', 'usr/bin', '/bin', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
    '--ro-bind', '/etc/fonts', '/etc/fonts', '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache',
    '--ro-bind', '/etc/localtime', '/etc/localtime',
    '--ro-bind', tools + '/runtime/chrome-linux64', '/chrome',
    '--ro-bind', tools + '/deps/usr/lib/x86_64-linux-gnu', '/deps',
    '--ro-bind', tools + '/deps/usr/share/fonts/opentype/noto', '/tmp/.local/share/fonts',
    '--ro-bind', linuxPath(bridge), '/isolated-chrome.py', '--bind', linuxPath(exchange), '/exchange',
    '--setenv', 'LD_LIBRARY_PATH', '/deps:/xlibs', '--setenv', 'HOME', '/tmp',
    '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'TZ', 'Asia/Shanghai',
    ...display, '--', '/usr/bin/python3', '-I', '-u', '/isolated-chrome.py', certificatePin,
  ], { windowsHide:true, stdio:'pipe', env: { SystemRoot:process.env.SystemRoot, WSL_UTF8:'1', WSLENV:'' } });
  const ports = new Map(), streams = new Map();
  const events = new EventTarget();
  let ended = false, errors = '';
  child.stderr.on('data', data => { errors = (errors + data).slice(-2500); });
  const send = (...args) => {
    if (!ended && !child.stdin.destroyed) child.stdin.write(JSON.stringify(args) + '\n');
  };
  const finish = () => {
    if (ended) return;
    ended = true;
    stopReading();
    if (errors && /FATAL|Traceback|bwrap:/.test(errors)) console.error(errors.slice(-900));
    for (const socket of streams.values()) socket.destroy();
    streams.clear();
    for (const entry of ports.values()) entry.reject(new Error('WSL2 browser closed: ' + errors));
    events.dispatchEvent(new Event('close'));
    child.stdin.end();
  };
  child.stdin.on('error', finish);
  child.on('error', finish);
  child.on('exit', finish);
  const stopReading = readBridgeFrames(child.stdout, ([op, key, value]) => {
    if (op === 'ready') {
      assert.equal(key, 65534);
      console.log(JSON.stringify({test:'browser-isolation',runtime:'linux-x64',uid:key,display:interactive ? 'wayland' : 'private',network:'loopback only',
        windowsMount:false,windowsInterop:false,windowsBrowser:false,transport:'anonymous pipes',profile:'tmpfs'}));
    }
    if (op === 'listening') ports.get(key).resolve();
    if (op === 'devtools') events.dispatchEvent(new MessageEvent('message', {data:key}));
    if (op === 'accept') {
      assert(ports.has(value), 'Unexpected origin');
      assert(!streams.has(key), 'Duplicate fixture stream');
      const socket = connect({host:'127.0.0.1',port:value});
      streams.set(key, socket);
      socket.on('data', data => send('chunk',key,data.toString('base64')));
      socket.on('error', () => socket.destroy());
      socket.on('close', () => { streams.delete(key); send('end',key); });
    }
    if (op === 'chunk') streams.get(key)?.write(Buffer.from(value, 'base64'));
    if (op === 'end') streams.get(key)?.destroy();
  });
  return {
    closed: new Promise(resolve => events.addEventListener('close', resolve, {once:true})),
    connectFixture(origin) {
      const url = new URL(origin);
      assert(['localhost','127.0.0.1'].includes(url.hostname) && ['https:','http:'].includes(url.protocol));
      const port = Number(url.port);
      assert(port >= 1024 && !ports.has(port) && ports.size < 2 && !ended);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Isolated test browser unavailable: ' + errors)), 35000);
        ports.set(port, {
          resolve: () => { clearTimeout(timer); resolve(); },
          reject: error => { clearTimeout(timer); reject(error); },
        });
        send('listen',port);
      });
    },
    files(method, params) {
      if (method === 'DOM.setFileInputFiles') {
        return { ...params, files: params.files.map(file => {
          const full = realpathSync(file);
          assert(full.startsWith(temporary + path.sep) && statSync(full).isFile());
          const dest = path.join(exchange, path.basename(full));
          copyFileSync(full,dest);
          return '/exchange/' + path.basename(full);
        }) };
      }
      if (method === 'Browser.setDownloadBehavior' && params.downloadPath) {
        assert.equal(realpathSync(params.downloadPath), path.join(exchange,'browser-downloads'));
        return { ...params, downloadPath:'/exchange/browser-downloads' };
      }
      return params;
    },
    addEventListener: events.addEventListener.bind(events),
    send: data => send('devtools',data),
    close: finish,
    async stop() {
      finish();
      if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => {
        const timer = setTimeout(() => { child.kill(); resolve(); }, 5000);
        child.once('exit', () => {clearTimeout(timer); resolve();});
      });
    },
  };
}
