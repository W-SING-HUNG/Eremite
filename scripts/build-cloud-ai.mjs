import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const require = createRequire(import.meta.url);
const ts = require('typescript');
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
if (ts.version !== lock.packages['node_modules/typescript'].version) throw Error('AI compiler outside lockfile');

const modules = ['runtime-engine', 'provider-engine', 'contracts', 'tools', 'chat-contracts', 'draft-policy', 'update-policy', 'document-session', 'document-runtime', 'document-contracts', 'tool-proposal-artifact', 'tool-catalog'];
const mappedSources = {'tool-proposal-artifact':'src/app/_services/ask-eremite-tool-proposal-artifact.ts','tool-catalog':'src/modules/automations/tools/catalog.ts','document-runtime':'src/platform/files/document-reader.ts','document-contracts':'src/platform/files/document-contracts.ts'};
const pureImports = new Map([['@/modules/automations/tools/catalog','./tool-catalog.mjs'],['@/platform/files/document-contracts','./document-contracts.mjs'],['@/platform/shared/normalization-rules.mjs','../../../src/platform/shared/normalization-rules.mjs'], ['@/modules/actions/rules.mjs','../../../src/modules/actions/rules.mjs']]);
const packages = ['ai', '@ai-sdk/openai-compatible', 'node:util', 'zod', 'node:path', 'node:crypto'];
const out = path.join(root, 'cloud/ai/shared');
mkdirSync(out, { recursive: true });
const hashes = {};
const hash = value => createHash('sha256').update(value).digest('hex');
for (const name of modules) {
  const f = mappedSources[name] ?? ('src/modules/ai/' + name + '.ts');
  const source = readFileSync(path.join(root, f), 'utf8');
  const emitted = ts.transpileModule(source, {
    fileName: f, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: false },
  });
  if (emitted.diagnostics?.some(row => row.category === ts.DiagnosticCategory.Error)) throw Error('AI source compilation failed: ' + f);
  let output = emitted.outputText.replace(/^import ["']server-only["'];\s*$/gmu, '')
    .replace(/(from\s+)(["'])(@\/modules\/ai\/|\.\/)([a-z-]+)\2/gu, (_, from, quote, _prior, target) => {
      if (!modules.includes(target)) throw Error('AI runtime imported an unapproved source module: ' + target);
      return from + quote + './' + target + '.mjs' + quote;
    });
  for (const [source,target] of pureImports) for (const quote of ['"',"'"]) output=output.replaceAll(quote+source+quote,quote+target+quote);
  const ast = ts.createSourceFile(f, output, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  for (const node of ast.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const target = node.moduleSpecifier?.text;
    if (target && !(name === 'provider-engine' && target === 'undici') && !packages.includes(target) && ![...pureImports.values()].includes(target) && !modules.some(name => target === './' + name + '.mjs'))
      throw Error('AI runtime imported an unapproved live dependency: ' + target);
  }
  const target = 'cloud/ai/shared/' + name + '.mjs';
  writeFileSync(path.join(root, target), output);
  hashes[target] = { source: f, sourceSha256: hash(source), sha256: hash(output) };
}
writeFileSync(path.join(out, 'build.json'), JSON.stringify(hashes, null, 2) + '\n');

// Only the Host's approved metadata is exported. The native executable graph
// stays in the desktop package.
const toolCatalog = [['conversions','file-converter'],['pdf','pdf-tools']].map(([binding, folder]) => {
  const filename = path.join(root, 'src/modules/automations/tools', folder, 'accepted-capabilities.json');
  const metadata = JSON.parse(readFileSync(filename, 'utf8'));
  const contractName = binding==='pdf'?'canonical-supplier-protocol-v1.json':'canonical-tool-contract-v1.1.json';
  const contract=JSON.parse(readFileSync(path.join(path.dirname(filename),contractName),'utf8'));
  const warningCodes=binding==='pdf'?contract.$defs.warningCode.enum:contract.$defs.warning.properties.code.enum;
  const packageVersion=lock.packages['node_modules/'+folder+'-core'].version;
  return 'export const ' + binding + ' = Object.freeze(' + JSON.stringify({...metadata,warningCodes,packageVersion}) + ');';
}).join('\n') + '\n';
writeFileSync(path.join(root, 'cloud/modules/native-tool-catalog.mjs'), toolCatalog);
