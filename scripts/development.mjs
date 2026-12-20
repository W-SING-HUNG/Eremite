import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cloudInputs } from './cloud-build.mjs';
import { verifyCloudArtifact } from './cloud-start.mjs';
import { createPrivateDirectory, directory } from './private-directory.mjs';

const usage = [
  'npm run dev                启动临时 HTTPS 服务，供本地开发使用',
  'npm run dev -- --root PATH 使用已准备的独立环境',
  'npm run test:unified:browser -- --preview-workspace  在隔离环境中体验示例工作区',
].join('\n');

const fail = code => { throw Object.assign(new Error(code), { code }); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function ensureBuild(root) {
  const npm = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const run = args => {
    if (!existsSync(npm)) fail('review_npm_required');
    const result = spawnSync(process.execPath, [npm, ...args], {
      cwd: root, stdio: 'inherit', windowsHide: true,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' },
    });
    if (result.status !== 0 || result.error) fail('review_build_failed');
  };
  if (!existsSync(path.join(root, 'node_modules', 'next', 'package.json'))) {
    console.error('请先在源码根目录执行 npm ci，再运行 npm run dev。');
    fail('review_dependencies_required');
  }
  if (!existsSync(path.join(root, 'cloud', 'node_modules', 'next', 'package.json'))) {
    console.log('正在安装锁定的服务端依赖…');
    run(['ci', '--prefix', 'cloud', '--ignore-scripts', '--no-audit', '--no-fund']);
  }
  const artifact = path.join(root, '.next-cloud');
  if (existsSync(artifact)) {
    const manifest = verifyCloudArtifact(artifact);
    const inputs = Object.fromEntries(cloudInputs.map(name => [name, digest(readFileSync(path.join(root, name)))]));
    if (manifest.sourceSha256 === digest(JSON.stringify(inputs))) return;
  }
  console.log('正在构建工作区…');
  run(['run', 'build']);
}

async function loopbackPorts() {
  const sockets = [];
  try {
    const ports = [];
    for (let i = 0; i < 2; i++) {
      const socket = createServer();
      await new Promise((resolve, reject) => {
        socket.once('error', reject).listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve);
      });
      sockets.push(socket);
      ports.push(socket.address().port);
    }
    return ports;
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

export async function startDevelopment({ projectRoot, prepareReview, startReview, args }) {
  if (args.length === 1 && args[0] === '--help') return console.log(usage);
  if (args.length) { console.error(usage); fail('review_command_invalid'); }

  const parent = directory(realpathSync(tmpdir()));
  const root = path.join(parent, 'eremite-dev-' + randomUUID());
  const relative = path.relative(projectRoot, root);
  if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)) {
    console.error('请将系统临时目录设在源码目录以外。');
    fail('review_root_protected');
  }
  ensureBuild(projectRoot);
  const [httpsPort, cloudPort] = await loopbackPorts();
  console.log('正在准备独立的本地开发环境…');
  createPrivateDirectory(root);
  const owned = lstatSync(root, { bigint: true });
  try {
    const { origin, caCertificateFile } = await prepareReview({ root, httpsPort, cloudPort });
    console.log('本次会话使用临时数据。注册请使用 .test 邮箱，输入 mailbox 查看验证码，输入 stop 停止并清理。');
    console.log('服务就绪后，可用下面的命令验证本次会话的 HTTPS 连接。');
    console.log('curl.exe --cacert "' + caCertificateFile + '" "' + origin + '/login"');
    await startReview({ root, registration: true });
  } finally {
    const current = lstatSync(root, { bigint: true });
    if (current.dev !== owned.dev || current.ino !== owned.ino || directory(root) !== root) fail('review_root_changed');
    rmSync(root, { recursive: true, maxRetries: 4 });
  }
}
