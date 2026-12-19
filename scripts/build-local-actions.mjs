// Build the original Local Actions components as a static, browser-only module.
import { createRequire } from "node:module";
import { readFileSync, realpathSync, writeFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { createHash } from "node:crypto";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const require = createRequire(import.meta.url);
const { webpack } = require("next/dist/compiled/webpack/webpack");
const packageLock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
for (const name of ["lucide-react", "typescript", "next"]) {
  const installed = require(name + "/package.json").version;
  if (installed !== packageLock.packages["node_modules/" + name]?.version) throw Error("UI tool or dependency outside package-lock: " + name);
}
const inside = (base, target) => {
  const relative = path.relative(base, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};
const ask = process.argv.includes('--ask');
const baseName = ask ? 'workspace-ask' : 'local-actions';
const moduleName = baseName + '.mjs';
const markdown = new Set();
if (ask) {
  const queue = ['react-markdown','remark-gfm'];
  while (queue.length) {
    const name = queue.pop();
    if (markdown.has(name)) continue;
    const entry = packageLock.packages['node_modules/'+name];
    if (!entry?.integrity) throw Error('Ask markdown module outside lockfile: '+name);
    markdown.add(name);
    queue.push(...Object.keys(entry.dependencies ?? {}));
  }
}
const entryDirectory = path.join(root, "cloud/web/local-actions");
const iconRoot = realpathSync(path.dirname(require.resolve("lucide-react/package.json")));
const allowedFiles = new Set([
  "src/app/_components/actions-workspace.tsx", "src/app/_components/tag-picker.tsx", "src/app/_components/command-trigger.tsx",
  "src/app/_lib/mutation-result.ts", "src/app/_lib/use-media-query.ts", "src/app/_lib/action-date.ts", "src/app/_lib/local-date.ts",
  "src/app/_lib/action-views.ts", "src/app/_lib/ui-keyboard.ts", "src/app/_lib/tag-picker-state.ts", "src/app/_lib/floating-position.ts",
  "src/app/_components/automations-workspace.tsx", "src/app/_components/automations/content-to-action-drafts-launcher.tsx",
  "src/app/_components/automations/file-converter-result-renderer.tsx", "src/app/_components/automations/pdf-tools-result-renderer.tsx",
  "src/app/_components/automations/file-converter-launcher.tsx", "src/app/_components/automations/pdf-tools-launcher.tsx",
  "src/app/_components/automations/workspace-tools-context.ts", "src/modules/automations/tools/catalog.ts", "src/app/_lib/automation-retry.ts",
  "src/app/_components/projects-workspace.tsx", "src/app/_components/project-ui-context.ts", "src/app/_components/project-lifecycle-controls.tsx",
  "src/app/_components/project-workspace-header.tsx", "src/app/_components/project-content-workspace.tsx",
  "src/app/_components/file-viewer/workspace-file-context.ts", "src/app/_components/file-viewer/file-lifecycle-drawer.tsx",
  "src/app/_components/file-viewer/file-lifecycle-panel.tsx", "src/app/_components/file-viewer/text-editor.tsx",
  "src/app/_components/trash-workspace.tsx", "src/app/_components/search-scope-form.tsx", "src/app/_components/tag-manager.tsx",
  "src/app/_components/folder-tree.tsx", "src/app/_components/folder-breadcrumbs.tsx",
  "src/app/_components/inbox-workspace.tsx", "src/app/_components/inbox-batch-dialog.tsx", "src/app/_components/inbox-processing-dialog.tsx", "src/app/_components/inbox-ui-context.ts",
  "src/app/_components/inbox-shared.mjs", "src/app/_components/destination-browser.tsx",
  "src/app/_lib/detail-form-key.ts", "src/app/_lib/workspace-context.ts", "src/app/_lib/resource-navigation.ts",
  "src/app/_lib/inbox-processing-ui.ts", "src/app/_lib/viewer-keyboard.ts", "src/app/_lib/file-upload-client.ts", "src/modules/inbox/upload-contract.ts",
  "src/platform/shared/normalization-rules.mjs",
  "cloud/sync/native-tool-options.mjs", "src/modules/automations/tools/native-format-policy.mjs",
  "src/modules/automations/tools/file-converter/accepted-capabilities.json", "src/modules/automations/tools/pdf-tools/accepted-capabilities.json",
  "src/app/_lib/overlay-stack.ts", "src/app/_lib/platform-shortcut.ts",
]);
const askSources = new Set([
  'src/app/_components/ask-eremite.tsx', 'src/app/_components/ask-message-content.ts',
  'src/app/_components/file-viewer/renderers/viewer-markdown-content.tsx', 'src/modules/viewer/markdown-complexity.ts',
  'src/app/_lib/ask-eremite-context.ts', 'src/app/_lib/ask-source-groups.ts',
  'src/modules/ai/chat-contracts.ts', 'src/modules/ai/document-contracts.ts',
  'cloud/web/local-actions/browser-jsx.mjs',
]);
const packageName = file => /^node_modules\/((?:@[^/]+\/)?[^/]+)/u.exec(file)?.[1];
function approved(resource) {
  const relative = path.relative(root, resource).split(path.sep).join("/");
  return (ask && (askSources.has(relative) || markdown.has(packageName(relative)))) || allowedFiles.has(relative) || /^src\/app\/_components\/(?:action|ui)\/[a-z-]+\.tsx?$/u.test(relative)
    || /^cloud\/web\/local-actions\/[a-z-]+\.tsx?$/u.test(relative)
    || (inside(iconRoot, resource) && /^dist[\\/]esm[\\/]/u.test(path.relative(iconRoot, resource)));
}
const sources = new Set();
const outputDirectory = path.join(root, "cloud/web/vendor");
const staging = mkdtempSync(path.join(outputDirectory, ".build-local-actions-"));
const aliases = {
  ...(ask ? {
    "@/modules/ai/chat-client$": path.join(entryDirectory,"ask-stream.ts"),
    "react/jsx-runtime$": path.join(entryDirectory,"browser-jsx.mjs"),
  } : {}),
  "@/app/_components/automations/tool-ui-registry$": path.join(entryDirectory, "workspace-tool-ui-registry.tsx"),
  "@/app/actions$": path.join(entryDirectory, "local-only.ts"),
  "@/app/resource-actions$": path.join(entryDirectory, "local-only.ts"),
  "next/navigation$": path.join(entryDirectory, "navigation.tsx"),
  "@/app/_components/file-viewer/quick-viewer$": path.join(entryDirectory, "quick-viewer.tsx"),
  "next/link$": path.join(entryDirectory, "navigation.tsx"),
  "@": path.join(root, "src"),
};
const stage = webpack({
  mode: "production", context: root, entry: path.join(entryDirectory, ask ? "ask-entry.tsx" : "entry.tsx"), devtool: false, target: "web",
  output: { path: staging, filename: moduleName, module: true, library: { type: "module" } },
  experiments: { outputModule: true },
  optimization: { minimize: false, splitChunks: false, runtimeChunk: false },
  externalsType: "var", externals: { react: "React", "react-dom": "ReactDOM" },
  resolve: { alias: aliases, extensions: [".tsx", ".ts", ".mjs", ".js"] },
  module: { rules: [{ test: /\.tsx?$/u, include: root, use: fileURLToPath(new URL("./local-actions-loader.cjs", import.meta.url)) }] },
  plugins: [{ apply(compiler) {
    compiler.hooks.compilation.tap("CheckOriginalActionsGraph", compilation => {
      compilation.hooks.finishModules.tap("CheckOriginalActionsGraph", modules => {
        for (const { resource } of modules) {
          if (!resource) continue;
          const file = realpathSync(resource);
          if (!approved(file)) compilation.errors.push(Error("Non-browser module in original Actions bundle: " + path.relative(root, file)));
          else if (!inside(iconRoot, file) && !markdown.has(packageName(path.relative(root,file).split(path.sep).join("/")))) sources.add(path.relative(root, file).split(path.sep).join("/"));
        }
      });
    });
  } }],
});
try {
  const stats = await new Promise((resolve, reject) => stage.run((error, result) => error ? reject(error) : resolve(result)));
  if (stats.hasErrors()) throw Error(stats.toString({ all: false, errors: true, errorDetails: true }));
  const unminified = readFileSync(path.join(staging, moduleName), 'utf8');
  const { minify } = require('next/dist/compiled/terser');
  const minified = await minify(unminified, { module: true, format: { comments: /^!/u } });
  if (!minified.code) throw Error('empty shared Actions bundle');
  const source = Buffer.from(minified.code + '\n');
  writeFileSync(path.join(staging, moduleName), source);
  if (source.byteLength > 240 * 1024) throw Error("shared Actions browser resource exceeds offline cache limit");
  mkdirSync(outputDirectory, { recursive: true });
  renameSync(path.join(staging, moduleName), path.join(outputDirectory, moduleName));
  const iconLicense = readFileSync(path.join(iconRoot, "LICENSE"));
  const notices = [iconLicense];
  for (const name of [...markdown].sort()) {
    const location = path.join(root,'node_modules',name);
    const version = JSON.parse(readFileSync(path.join(location,'package.json'),'utf8')).version;
    if (version !== packageLock.packages['node_modules/'+name].version) throw Error('Ask package version outside lockfile: '+name);
    let license;
    for (const name of ['LICENSE','license','LICENSE.md','license.md','LICENSE-MIT']) {
      try { license=readFileSync(path.join(location,name)); break; }
      catch(error) { if(error.code!=='ENOENT')throw error; }
    }
    if (!license) throw Error('Missing Ask dependency license: '+name);
    notices.push(Buffer.from('\n\n'+name+'@'+version+'\n'), license);
  }
  const notice = Buffer.concat(notices);
  writeFileSync(path.join(outputDirectory, ask ? "LICENSE.workspace-ask.txt" : baseName + "-LICENSE.txt"), notice);
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const hashes = Object.fromEntries([...sources, "scripts/build-local-actions.mjs", "scripts/local-actions-loader.cjs", "package-lock.json"].sort()
    .map(file => [file, hash(readFileSync(path.join(root, file)))]));
  writeFileSync(path.join(outputDirectory, baseName + "-build.json"), JSON.stringify({
    version: 1, sha256: hash(source), licenseSha256: hash(notice), sources: hashes,
  }, null, 2) + "\n");
  console.log(`Shared Local ${ask ? "Ask" : "Actions"} UI built from ${sources.size} browser-safe source modules (${source.length} bytes)`);
} finally {
  await new Promise((resolve, reject) => stage.close(error => error ? reject(error) : resolve()));
  // Only the dedicated mkdtemp sibling is removed.
  if (path.dirname(realpathSync(staging)) !== outputDirectory || !path.basename(staging).startsWith(".build-local-actions-")) throw Error("unsafe Actions build cleanup");
  rmSync(staging, { recursive: true, force: true });
}
