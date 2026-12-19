import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// This runs only in the existing private Linux-browser fixture. Exercise the
// public UI, including an actual downloaded file, across a forgotten password.
export async function checkWorkspaceRecovery({ id, origin, email, password, cdp, until, temporary,
  fill, press, pressSecondary, setOffline, inbox, unlock, manifest, browser }) {
  const ev = expression => cdp.evaluate(id, expression);
  const ready = selector => until(() => ev('!!document.querySelector(' + JSON.stringify(selector) + ')?.getClientRects().length'), selector);
  const click = async selector => {
    await ready(selector);
    await ev('document.querySelector(' + JSON.stringify(selector) + ').click()');
  };
  const go = async target => {
    await cdp.send('Page.navigate', { url: origin + target }, id);
    await until(() => ev('location.pathname===' + JSON.stringify(target.split('#')[0]) + ' && document.readyState==="complete"'), 'navigate ' + target.split('#')[0]);
  };
  const take = async name => {
    if (!process.env.EREMITE_ENTRY_SCREENSHOTS) return;
    await ev('document.fonts.ready.then(()=>true)');
    await new Promise(resolve => setTimeout(resolve, 520));
    assert(await ev('document.documentElement.scrollWidth <= innerWidth'));
    const { data } = await cdp.send('Page.captureScreenshot', { format:'png', captureBeyondViewport:false }, id);
    writeFileSync(path.join(process.env.EREMITE_ENTRY_SCREENSHOTS, name + '.png'), Buffer.from(data,'base64'));
  };
  await cdp.send('Emulation.setDeviceMetricsOverride', { width:390, height:844, deviceScaleFactor:1, mobile:true }, id);
  const downloads = path.join(temporary,'exchange','browser-downloads');
  mkdirSync(downloads);
  const { targetInfo } = await cdp.send('Target.getTargetInfo', {}, id);
  await cdp.send('Browser.setDownloadBehavior', { behavior:'allow', downloadPath:downloads, browserContextId:targetInfo.browserContextId });
  const opened = () => ev("document.querySelector('.unified-sync')?.dataset.status==='synced' && !!document.querySelector('.unified-section')");
  await go('/register');
  await ready('#signup-email-form');
  await fill(id,'email',email);
  await click('#signup-email-form button[type=submit]');
  await ready('#signup-code-form');
  await fill(id,'code',(await inbox('registration_code')).code);
  await fill(id,'password',password);
  await click('#signup-code-form button[type=submit]');
  await until(opened,'registration opens workspace');
  await go('/onboarding');
  await ready('#onboarding-name input');
  await ev("document.querySelector('[name=displayName]').value='QA Sample'; document.querySelector('[name=workspaceName]').value='摄影工作室'");
  await click('#onboarding-next');
  await click('#onboarding-organize [value=tags]');
  await click('#onboarding-next');
  await ready('#onboarding-ready h2');
  await click('#onboarding-next');
  await until(opened,'saved preference');
  await ready('.tag-manager');
  assert.equal(await ev("document.querySelector('.workspace-name').textContent"),'摄影工作室');
  await take('preferences');
  await press(id,'资料库');
  await click('.unified-topbar-search');
  await until(() => ev("[...document.querySelectorAll('.unified-command-dialog[open] li button')].some(b=>b.querySelector('strong')?.textContent==='新建行动' && !b.disabled)"), 'quick-create action is available');
  await ev("[...document.querySelectorAll('.unified-command-dialog[open] li button')].find(b=>b.querySelector('strong')?.textContent==='新建行动').click()");
  await ready('.action-create-dialog input[name=title]');
  await press(id,'取消');
  await press(id,'资料库');
  await setOffline(true);
  await pressSecondary(id,'本机原件');
  await ready('input[name=original]');
  const payload = 'synthetic unsynced original';
  await ev(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(payload)}], 'local-only.txt', { type:'text/plain' }));
    const input = document.querySelector('input[name=original]');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles:true }));
    return true;
  })()`);
  await press(id,'保存原件到本机');
  await until(() => ev("document.querySelector('.unified-sync').innerText.includes('1 份待传')"), 'file-only queue is counted');
  await take('offline-file');
  await press(id,'导出待同步修改');
  function verifyExport(filename) {
    const value = JSON.parse(readFileSync(filename, 'utf8'));
    assert(value.complete && value.pending.length === 0 && value.files.length === 1);
    const original = value.files[0];
    assert.equal(original.fileName,'local-only.txt');
    assert.equal(Buffer.from(original.base64,'base64').toString(),payload);
    assert.equal(original.sha256,createHash('sha256').update(payload).digest('hex'));
  }
  const download = name => until(() => {
    const file = path.join(downloads, name);
    if (existsSync(file)) { verifyExport(file); return true; }
    return false;
  }, 'recovery JSON with the original bytes');
  await download('eremite-pending-operations.json');
  renameSync(path.join(downloads,'eremite-pending-operations.json'), path.join(downloads,'before-reset.json'));
  // Leave the document before restoring the network so only the old vault
  // contains this file. Do not allow background sync to satisfy the check.
  await cdp.send('Page.navigate', { url:'about:blank' }, id);
  await until(() => ev("location.href==='about:blank'"), 'offline work parked');
  await setOffline(false);
  await go('/account');
  await click('#account-logout button');
  await ready('#login-form');
  await go('/recover');
  await ready('#recovery-request-form');
  await fill(id,'email',email);
  await click('#recovery-request-form button');
  const { emailToken } = await inbox('password_recovery');
  assert(emailToken);
  await go('/help');
  await go('/recover#emailToken=' + encodeURIComponent(emailToken));
  await ready('#password-reset-form');
  const updated = 'Synthetic changed account password 2026';
  await fill(id,'newPassword',updated);
  await click('#password-reset-form button');
  await click('#password-updated a');
  await ready('#login-form');
  await fill(id,'login',email);
  await fill(id,'password',updated);
  await click('#login-form button[type=submit]');
  await ready('#mfa-form');
  await fill(id,'totp',(await inbox('login_code')).code);
  await click('#mfa-form button[type=submit]');
  await until(() => ev("location.pathname==='/workspace' && document.querySelector('.identity-unlock:not([data-unlock-state=opening]),.unified-section') !== null"), 'login after password reset');
  const mode = await ev("document.querySelector('.identity-unlock')?.dataset.unlockState ?? 'workspace'");
  assert.equal(mode,'legacy','existing key is preserved after password reset');
  await unlock(id, updated);
  await ready('.unlock-status');
  await click('.unlock-fallback summary');
  await take('choose-copy');
  await click('button[value=rebuild]');
  await until(opened, 'owner can open a separate replica without old password');
  await pressSecondary(id,'本机原件');
  await click('.retained-copies summary');
  await fill(id,'oldPassword',updated);
  await press(id,'导出保留的修改');
  await until(() => ev("document.querySelector('.retained-copies [role=status]')?.textContent.includes('未完成')"), 'wrong old key rejected');
  await fill(id,'oldPassword',password);
  await press(id,'导出保留的修改');
  await until(() => ev("document.querySelector('.retained-copies [role=status]')?.textContent.includes('已生成')"), 'old password grants export');
  await download('eremite-pending-operations.json');
  assert.deepEqual(readFileSync(path.join(downloads,'eremite-pending-operations.json')), readFileSync(path.join(downloads,'before-reset.json')));
  await take('retained');
  await press(id,'锁定本机');
  await ready('input[name=phrase]');
  await unlock(id,updated);
  await until(opened, 'new password unlocks the replacement');
  await press(id,'资料库');
  assert(!await ev("document.querySelector('.library-view')?.innerText.includes('local-only.txt')"));
  console.log(JSON.stringify({test:'workspace-recovery',artifactSha256:manifest.artifactSha256, browser, syntheticOnly:true,
    preference:true,quickCreate:true,unsyncedOriginal:true,exportDigest:true,newPasswordOnly:true,oldProofRequired:true,retainedBytes:true,noReplay:true}));
}
