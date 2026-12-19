import { readFileSync } from 'node:fs';
import path from 'node:path';
import { brandAssets, accessHeader, identityBackdrop } from './brand.mjs';

const page = `<!doctype html><html lang="zh-CN" data-eremite-release="__RELEASE__"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>导出工作区 · Eremite</title><link rel="stylesheet" href="/assets/access.css?v=__RELEASE__">${brandAssets('__RELEASE__', { motion: true })}</head><body class="access-body export-body">
${accessHeader('__RELEASE__', '<a href="/account#data-heading" id="back">返回账号设置</a><button type="button" id="locale">中文 / EN</button>')}
<main class="access-main"><section class="access-card"><h1 id="title">导出工作区数据</h1>
<p id="scope">导出内容包括已同步的资料、历史版本原件、专案、行动、标签、AI 对话及工具记录。请先同步仅保存在本机的修改。</p>
<p id="format">导出期间请暂停编辑工作区。下载完成后，请使用支持 TAR 格式的工具解压文件。</p>
<button type="button" id="download" disabled>下载 TAR 档案</button><p role="status" aria-live="polite" id="status"></p>
<form id="reauth" method="post" action="/api/account/reauthenticate" hidden><label id="password-label" for="password">当前密码</label><input id="password" name="currentPassword" autocomplete="current-password" type="password" required>
<label id="totp-label" for="totp">验证器动态码</label>
<div id="verification-input"><input id="totp" class="verification-code" type="password" name="totp" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required>
<button id="request-code" class="secondary" type="button" hidden>发送验证码</button></div>
<button id="verify" type="submit">验证身份</button></form>
<a href="/login" id="login" hidden>前往登录</a></section></main>
<script type="module" src="/assets/export.js"></script>${identityBackdrop}</body></html>`;

export function renderExportWeb(asset, artifactRoot, release) {
  if (asset === 'export-page') return { body: page.replaceAll('__RELEASE__', /^[a-f0-9]{64}$/u.test(release ?? '') ? release : ''), type: 'text/html; charset=utf-8' };
  return { body: readFileSync(path.join(artifactRoot, 'cloud/web/export-client.js')), type: 'text/javascript; charset=utf-8' };
}
