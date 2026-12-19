import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createCloudFiles } from '../cloud/modules/files.mjs';
import { getCloudHost } from '../cloud/runtime/host.mjs';
import { docxFixture } from './document-fixtures.mjs';
import { writePdfFixture } from './pdf-tools-fixture.mjs';

export async function seedManagedBrowserFiles(temporary, runtime, session) {
  const {identity}=getCloudHost();
  const context=identity.resolveSession(session.cookie.split('=')[1]);
  const files=createCloudFiles(runtime,context,{identity});
  const pdf=path.join(temporary,'browser-managed-fixture.pdf');
  await writePdfFixture(pdf,[{label:'First',width:200,height:300},{label:'Second',width:300,height:400}]);
  for(const [fileName,bytes] of [['browser-managed-office.docx',await docxFixture()], ['browser-managed-fixture.pdf',readFileSync(pdf)]]){
    await files.upload({fileName,byteSize:bytes.length,idempotencyKey:randomUUID()},Readable.from([bytes]));
  }
}

export async function checkManagedToolsBrowser({desktop,mobile,cdp,press,until,db,workspaceId,manifest,browserVersion}) {
  const scalar = statement => db.prepare(statement).get(workspaceId).n;
  const runCount = () => scalar("SELECT COUNT(*) AS n FROM automation_runs WHERE workspace_id=? AND automation_key LIKE 'workspace.native.%'");
  const click = (tab, finder, label) => until(() => cdp.evaluate(tab,
    `(() => { const control = ${finder}; if (!control?.getClientRects().length || control.disabled || control.closest('[inert]')) return false; control.click(); return true; })()`), label);
  const byText = (selector, value) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.textContent.trim() === ${JSON.stringify(value)})`;
  const waitComplete = (tool, name) => until(() => db.prepare(
    "SELECT output_payload_json AS result FROM automation_runs WHERE workspace_id=? AND target_id=? AND status='completed'").get(workspaceId, tool)?.result, name, 90000);

  await press(desktop,'自动化中心');
  await click(desktop, byText('.tool-list-row strong','文件格式转换器'),'desktop converter launcher');
  await click(desktop, byText('[role=option] small','browser-managed-office.docx'),'desktop fixed DOCX source');
  await press(desktop,'转换文件');
  await until(() => cdp.evaluate(desktop, "document.querySelector('[role=alertdialog]')?.innerText.includes('工作区执行宿主')"),'explicit desktop conversion confirmation');
  assert.equal(runCount(),0);
  await press(desktop,'确认运行');
  const conversion=JSON.parse(await waitComplete('core.file-converter','desktop real DOCX conversion'));
  assert.equal(conversion.supplier.engine.id,'libreoffice');
  assert.equal(conversion.originalName,'browser-managed-office.pdf');

  await click(mobile, "document.querySelector('.unified-mobile-menu summary')",'mobile workspace navigation');
  await press(mobile,'自动化中心');
  await click(mobile, byText('.tool-list-row strong','PDF 工具'),'mobile PDF launcher');
  await click(mobile, "document.querySelector('.tool-launcher-form button[aria-haspopup=listbox]')",'PDF operation picker');
  await click(mobile, byText('[role=option]','拆分 PDF'),'select PDF split');
  await click(mobile, byText('[role=option] small','browser-managed-fixture.pdf'),'mobile fixed PDF source');
  await until(() => cdp.evaluate(mobile,"document.querySelector('.pdf-tools-dependency')?.innerText.includes('qpdf')"),'mobile real qpdf availability');
  await press(mobile,'运行 PDF 工具');
  await until(() => cdp.evaluate(mobile,"document.querySelector('[role=alertdialog]')?.innerText.includes('工作区执行宿主')"),'explicit mobile split confirmation');
  assert.equal(runCount(),1);
  await press(mobile,'确认运行');
  const split=JSON.parse(await waitComplete('core.pdf-tools','mobile real PDF split'));
  assert.equal(split.supplier.engine.id,'qpdf');
  assert.equal(split.outputs.length,2);
  assert.ok(await cdp.evaluate(mobile,'innerWidth === 375 && document.documentElement.scrollWidth <= 376'));
  await until(() => cdp.evaluate(mobile, "document.querySelector('.pdf-tools-result-summary')?.innerText.includes('2 个 PDF')"),'mobile history shows published originals');
  await cdp.evaluate(desktop, "document.querySelector('.run-inspector .detail-close')?.click()");
  await click(desktop, "[...document.querySelectorAll('button.run-row strong')].find(node=>node.textContent==='PDF 工具')",'same-account history propagated to desktop');
  await until(() => cdp.evaluate(desktop, "document.querySelector('.pdf-tools-result-summary')?.innerText.includes('2 个 PDF')"),'desktop opens mobile-created results');
  console.log(JSON.stringify({test:'unified-managed-tools-browser',browser:browserVersion.product,artifactSha256:manifest.artifactSha256,
    viewport:375,desktopRealLibreOffice:true,mobileRealQpdf:true,sharedToolHistory:true,confirmationBeforeDispatch:true,syntheticOnly:true}));
}
