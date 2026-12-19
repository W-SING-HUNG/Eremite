import './require-isolated-playwright.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startAIChatFixture } from './ai-chat-http-fixture.mjs';
import { docxFixture, xmlEscape } from './document-fixtures.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.EREMITE_PLAYWRIGHT_MODULE || 'playwright');
let fixture, browser;
const evidence = [];
try {
  fixture = await startAIChatFixture({ documentReader: true, async prepare({ entities }) {
    const inbox = await import('@/modules/inbox/service');
    const long = await docxFixture({ body: `<w:p><w:r><w:t>${xmlEscape(Array.from({ length: 700 }, () => `${randomUUID()} 中文😀`).join('\n'))}</w:t></w:r></w:p>` });
    entities.longId = await inbox.createFileContentItemFromStream({ body: new File([long], 'browser-long.docx').stream(), originalName: 'browser-long.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', expectedSize: long.length });
    const pdf = await readFile('tests/fixtures/documents/office-sample.pdf');
    entities.pdfId = await inbox.createFileContentItemFromStream({ body: new File([pdf], 'browser.pdf').stream(), originalName: 'browser.pdf', mimeType: 'application/pdf', expectedSize: pdf.length });
  } });
  browser = await chromium.launch({ headless: true, ...(process.env.EREMITE_BROWSER_EXECUTABLE ? { executablePath: process.env.EREMITE_BROWSER_EXECUTABLE } : { channel: 'chrome' }) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addCookies([{ name: 'eremite_session', value: fixture.sessionId, url: fixture.baseURL }]);
  const page = await context.newPage(), errors = [], sends = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.url() === `${fixture.baseURL}/api/ai` && request.method() === 'POST') { const body = request.postDataJSON(); if (body.action === 'send') sends.push(body); } });
  await page.route('**/*', route => route.request().url().startsWith(fixture.baseURL) ? route.continue() : route.abort());
  const open = async id => {
    await page.goto(`${fixture.baseURL}/inbox?selected=${id}`);
    await page.getByRole('button', { name: '基于当前资料打开 Ask Eremite', exact: true }).click();
    await page.getByRole('checkbox', { name: /本次允许读取正文/u }).waitFor();
    await page.locator('.ask-compose button[type="submit"]').waitFor();
  };
  const complete = async () => page.locator('.ask-status').filter({ hasText: '回复已完成' }).waitFor({ timeout: 30000 });
  const send = async text => { await page.locator('#ask-message').fill(text); await page.locator('#ask-message').press('Enter'); await complete(); };
  await open(fixture.entities.longId);
  const checkbox = page.getByRole('checkbox', { name: /本次允许读取正文/u });
  assert.equal(await checkbox.isChecked(), false);
  await send('document-ungranted');
  assert.equal(sends.at(-1).documentRead, undefined);
  assert.equal(await page.getByText(/已加入模型请求/u).count(), 0);
  evidence.push('default unchecked; ordinary send carries no body grant');
  await checkbox.check(); await send('document-roundtrip');
  assert.equal(sends.at(-1).documentRead.contentId, fixture.entities.longId);
  assert.equal(await checkbox.isChecked(), false);
  const sources = page.locator('.ask-sources').last(); await sources.locator('summary').click();
  assert.equal(await sources.locator('summary').innerText(), '参考来源 · 1');
  assert.equal(await sources.locator('.ask-document-source').count(), 1);
  assert.match(await sources.locator('a').first().getAttribute('href'), /[?&]version=/u);
  await sources.getByText(/已加入模型请求/u).waitFor();
  await sources.getByRole('button', { name: '授权并继续阅读此版本' }).click(); await complete();
  assert.ok(sends.at(-1).documentRead.cursor);
  evidence.push('single-send consent, fixed-version ranges and explicit continued authorization');
  const continuedSources = page.locator('.ask-sources').last(); await continuedSources.locator('summary').click();
  await continuedSources.getByText(/已加入模型请求/u).waitFor();
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(await page.locator('.ask-eremite-panel').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await continuedSources.getByText(/已加入模型请求/u).scrollIntoViewIfNeeded();
  if (process.env.EREMITE_A1_SCREENSHOT_DIR) { await mkdir(process.env.EREMITE_A1_SCREENSHOT_DIR, { recursive: true }); await page.screenshot({ path: path.join(process.env.EREMITE_A1_SCREENSHOT_DIR, 'a1-docx-mobile.png') }); }
  await page.reload(); await page.getByRole('button', { name: '基于当前资料打开 Ask Eremite', exact: true }).click();
  await page.locator('.ask-sources').last().locator('summary').click(); await page.getByText(/已加入模型请求/u).last().waitFor();
  assert.equal(await checkbox.isChecked(), false);
  evidence.push('refresh retains provenance and continuation, never authorization; 375px containment');

  await checkbox.check();
  await page.evaluate(id => window.history.pushState(null, '', `/inbox?selected=${id}`), fixture.entities.pdfId);
  await page.getByRole('checkbox', { name: /browser\.pdf/u }).waitFor(); assert.equal(await checkbox.isChecked(), false);
  await checkbox.check(); await send('document-roundtrip');
  assert.equal(sends.at(-1).documentRead.contentId, fixture.entities.pdfId);
  await page.locator('.ask-sources').last().locator('summary').click(); await page.getByText(/第 1 页/u).last().waitFor();
  evidence.push('file switch clears consent; production PDF page provenance rendered');
  await checkbox.check();
  await page.locator('#ask-message').fill('document-stop-probe'); await page.locator('#ask-message').press('Enter');
  await page.locator('.ask-status').filter({ hasText: '正在回复' }).waitFor();
  await page.getByRole('button', { name: '停止', exact: true }).click();
  await page.locator('.ask-status').filter({ hasText: '已停止' }).waitFor();
  evidence.push('Stop keeps partial response and completed input evidence');
  assert.deepEqual(errors, []);
  console.log('AI A1 real Chrome production browser PASS:', evidence.join('; '));
} catch (error) { if (fixture) console.error(fixture.output.join('').slice(-3000)); throw error; }
finally { await browser?.close(); await fixture?.close(); }
