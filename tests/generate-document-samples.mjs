// Opt-in fixture authoring only. No user documents or default Office profile.
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const candidates = [process.env.EREMITE_SOFFICE_PATH, 'C:/Program Files/LibreOffice/program/soffice.com', 'D:/Program Files/LibreOffice/program/soffice.com', 'D:/LibreOffice/program/soffice.com'].filter(Boolean);
let executable;
for (const candidate of candidates) { try { await access(candidate); executable = candidate; break; } catch {} }
if (!executable) throw new Error('Fixture generation needs an explicitly installed LibreOffice; C: and D: candidates checked.');
const root = await mkdtemp(path.join(tmpdir(), 'eremite-a1-office-'));
const output = path.resolve('tests/fixtures/documents');
const run = args => new Promise((resolve, reject) => {
  const child = spawn(executable, args, { shell: false, windowsHide: true, env: { ...process.env, TEMP: root, TMP: root }, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = ''; child.stdout.on('data', chunk => { text += chunk; }); child.stderr.resume();
  const timer = setTimeout(() => { child.kill(); reject(new Error('fixture_office_timeout')); }, 60000);
  child.once('error', reject); child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve(text) : reject(new Error('fixture_office_failed')); });
});
try {
  await mkdir(output, { recursive: true });
  const source = `<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text"><office:styles><text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix="."/></text:list-style></office:styles><office:automatic-styles><style:style style:name="Next" style:family="paragraph"><style:paragraph-properties fo:break-before="page"/></style:style></office:automatic-styles><office:body><office:text><text:h text:outline-level="1">Eremite A1 实际引擎样本</text:h><text:p>OFFICE-FIRST 中文正文，安全阅读。</text:p><text:list text:style-name="L1"><text:list-item><text:p>LIST-ONE</text:p></text:list-item><text:list-item><text:p>LIST-TWO</text:p></text:list-item></text:list><table:table table:name="A1"><table:table-column table:number-columns-repeated="2"/><table:table-row><table:table-cell office:value-type="string"><text:p>CELL-A1</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>CELL-B1</text:p></table:table-cell></table:table-row></table:table><text:p text:style-name="Next">OFFICE-SECOND 第二页，结束。</text:p></office:text></office:body></office:document>`;
  const input = path.join(root, 'office-sample.fodt'); await writeFile(input, source);
  const profile = `-env:UserInstallation=${pathToFileURL(path.join(root, 'profile')).href}`;
  const version = (await run(['--version'])).trim();
  for (const format of ['docx:Office Open XML Text', 'pdf:writer_pdf_Export']) await run([profile, '--headless', '--convert-to', format, '--outdir', output, input]);
  const manifest = { origin: 'Synthetic fixture authored by Eremite tests; generated using a fresh isolated LibreOffice profile.', engine: version, files: {} };
  for (const name of ['office-sample.docx', 'office-sample.pdf']) { const bytes = await readFile(path.join(output, name)); manifest.files[name] = { byteSize: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }; }
  await writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log('Generated two synthetic real-engine fixtures and SHA-256 manifest.');
} finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
