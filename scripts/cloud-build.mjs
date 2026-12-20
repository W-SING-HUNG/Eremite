import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { artifactFiles, cloudEnvironment, cloudFrameworkVersion, cloudNodeVersion, networkClientVersion, verifyCloudArtifact } from './cloud-start.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const failure = code => Object.assign(new Error(code), { code });
export const cloudInputs = Object.freeze([
  "cloud/http/native-tool-handler.mjs",
  "cloud/http/native-tool-frame.mjs",
  "cloud/modules/native-tool-runs.mjs",
  "cloud/runtime/managed-native-tools.mjs",
  "cloud/runtime/native-executor-config.mjs",
  "cloud/runtime/review-registration-config.mjs",
  "src/modules/automations/tools/native-format-policy.mjs",
  "cloud/modules/native-tool-catalog.mjs",
  'cloud/package.json', 'cloud/package-lock.json', 'cloud/next.config.mjs', 'cloud/THIRD-PARTY-NOTICES.md',
  'cloud/app/healthz/route.js', 'cloud/app/[[...path]]/route.js',
  'cloud/runtime/data.mjs', 'cloud/migrations/0001_foundation.sql',
  'src/platform/runtime/target.mjs', 'scripts/cloud-start.mjs',
  "cloud/http/core-entries.mjs",
  "cloud/http/sync-entries.mjs",
  "cloud/http/export-handler.mjs",
  "cloud/export/workspace.mjs",
  "cloud/export/tar.mjs",
  "cloud/identity/account-export.mjs",
  "cloud/web/export-page.mjs",
  "cloud/web/export-client.js",
  "cloud/sync/service.mjs",
  "cloud/sync/pages.mjs",
  "cloud/migrations/0014_workspace_sync.sql",
  "cloud/migrations/0015_unified_history.sql",
  "cloud/migrations/0016_sync_history.sql",
  "cloud/migrations/0017_ai_execution_binding.sql",
  "cloud/migrations/0018_registration_mail.sql",
  "cloud/migrations/0019_account_security.sql",
  "cloud/migrations/0020_mail_delivery.sql",
  "cloud/migrations/0021_support_tickets.sql",
  "cloud/migrations/0022_email_authentication.sql",
  "cloud/modules/support.mjs",
  "cloud/identity/account-security.mjs",
  "cloud/sync/device-lifecycle.mjs",
  "cloud/admission/mail-address.mjs",
  "cloud/admission/mail-feedback.mjs",
  "cloud/admission/mail-resend.mjs",
  "cloud/runtime/mail-provider-config.mjs",
  "cloud/http/mail-handler.mjs",
  "cloud/ai/handler.mjs",
  "cloud/ai/workspace-host.mjs",
  "cloud/ai/action-updates.mjs",
  "cloud/ai/shared/update-policy.mjs",
  "cloud/ai/shared/tool-proposal-artifact.mjs",
  "cloud/ai/shared/tool-catalog.mjs",
  "cloud/ai/chat-store.mjs",
  "cloud/ai/credentials.mjs",
  "cloud/runtime/windows-private-file.mjs",
  "cloud/ai/shared/build.json",
  "cloud/ai/shared/runtime-engine.mjs",
  "cloud/ai/shared/provider-engine.mjs",
  "cloud/ai/shared/contracts.mjs",
  "cloud/ai/shared/tools.mjs",
  "cloud/ai/shared/chat-contracts.mjs",
  "cloud/ai/shared/draft-policy.mjs",
  "cloud/ai/shared/document-session.mjs",
  "cloud/ai/shared/document-runtime.mjs",
  "cloud/ai/shared/document-contracts.mjs",
  "cloud/ai/documents.mjs",
  "cloud/modules/common.mjs",
  "cloud/modules/projects.mjs",
  "cloud/modules/folders.mjs",
  "cloud/modules/inbox.mjs",
  "cloud/modules/automation-history.mjs",
  "src/app/_services/inbox-outcomes.mjs",
  "cloud/modules/actions.mjs",
  "cloud/modules/tags.mjs",
  "cloud/modules/search.mjs",
  "cloud/modules/core.mjs",
  "cloud/web/page.mjs",
  "cloud/web/product.mjs",
  "cloud/web/brand.mjs",
  "cloud/web/brand.css",
  "cloud/web/product.css",
  "cloud/web/product-tour.js",
  "cloud/web/vendor/product-motion.js",
  "cloud/web/vendor/product-motion-LICENSE.txt",
  "cloud/web/eremite-archive-light.webp",
  "cloud/web/eremite-folios.webp",
  "cloud/web/eremite-ask.webp",
  "cloud/web/product-sky.js",
  "cloud/web/device-access.js",
  "cloud/web/vendor/qrcode-generator.js",
  "cloud/web/vendor/qrcode-generator-LICENSE.txt",
  "cloud/web/eremite-account-light.webp",
  "cloud/web/fonts/eremite-wordmark.woff2",
  "cloud/web/eremite-product-hero.webp",
  "cloud/web/eremite-tour-viewer.webp",
  "cloud/web/eremite-tour-automation.webp",
  "cloud/web/eremite-mobile-library.webp",
  "cloud/web/eremite-mobile-viewer.webp",
  "cloud/web/eremite-mobile-actions.webp",
  "cloud/web/fonts/eremite-display.woff2",
  "cloud/web/fonts/eremite-text.woff2",
  "cloud/web/fonts/OFL-noto-sans-sc.txt",
  "cloud/web/fonts/OFL-inter.txt",
  "cloud/web/product-feedback.js",
  "cloud/web/support.js",
  "cloud/web/unified-shell.html",
  "cloud/web/unified-app.mjs",
  "cloud/web/unified-core.mjs",
  "cloud/web/vendor/local-actions.mjs",
  "cloud/web/vendor/workspace-ask.mjs",
  "cloud/web/vendor/workspace-ask-build.json",
  "cloud/web/vendor/LICENSE.workspace-ask.txt",
  "cloud/web/vendor/local-actions-build.json",
  "cloud/web/vendor/local-actions-LICENSE.txt",
  "cloud/web/unified-files.mjs",
  "cloud/web/unified-recovery.mjs",
  "cloud/web/unified-native.mjs",
  "cloud/web/unified-vault.mjs",
  "cloud/sync/replica.mjs",
  "cloud/sync/indexed-replica.mjs",
  "src/app/_components/inbox-shared.mjs",
  "src/app/styles.css",
  "cloud/web/client.js",
  "cloud/web/cloud.css",
  "cloud/web/identity.css",
  "src/platform/shared/normalization-rules.mjs",
  "src/modules/projects/rules.mjs",
  "src/modules/inbox/rules.mjs",
  "src/modules/actions/rules.mjs",
  "src/modules/tags/rules.mjs",
  "cloud/runtime/host.mjs",
  "cloud/runtime/secrets.mjs",
  "cloud/runtime/workspace.mjs",
  "cloud/identity/identity.mjs",
  "cloud/identity/password.mjs",
  "cloud/identity/schema.sql",
  "cloud/http/security.mjs",
  "cloud/http/entries.mjs",
  "cloud/http/handler.mjs",
  "cloud/migrations/0002_identity.sql",
  "cloud/migrations/0003_workspace.sql",
  "cloud/runtime/coordination.mjs",
  "cloud/runtime/file-storage.mjs",
  "cloud/modules/files.mjs",
  "cloud/modules/file-preview.mjs",
  "cloud/http/file-entries.mjs",
  "cloud/http/file-handler.mjs",
  "cloud/migrations/0004_files.sql",
  "cloud/migrations/0005_coordination.sql",
  "src/modules/inbox/text-editing-rules.mjs",
  "src/modules/viewer/http-rules.mjs",
  "src/modules/viewer/format-rules.mjs",
  "src/platform/files/zip-inspection-rules.mjs",
  "src/platform/files/image-metadata-rules.mjs",
  "src/platform/files/docx-metadata-rules.mjs",
  "src/platform/files/document-reader.process.mjs",
  "src/platform/files/document-pdf.mjs",
  "src/platform/files/document-docx.mjs",
  "src/platform/files/document-zip.mjs",
  "cloud/web/vendor/pdf.mjs",
  "cloud/web/vendor/pdf.worker.mjs",
  "cloud/web/vendor/pdf-LICENSE.txt",
  "cloud/web/vendor/pdf-assets.json",
  "cloud/ops/backup.mjs",
  "cloud/ops/restore.mjs",
  "cloud/ops/restic.mjs",
  "cloud/ops/retention.mjs",
  "cloud/ops/maintenance.mjs",
  "scripts/cloud-maintenance.mjs",
  "cloud/ops/restic-transport.mjs",
  "scripts/cloud-backup.mjs",
  "cloud/web/file-viewer.js",
  "cloud/web/pwa.js",
  "cloud/web/service-worker.js",
  "cloud/web/icon.svg",
  "cloud/web/mark.svg",
  "cloud/web/icon-192.png",
  "cloud/web/icon-512.png",
  "cloud/web/icon-maskable.png",
  "cloud/web/apple-touch-icon.png",
  "cloud/modules/database-tool.mjs",
  "cloud/migrations/0006_database_tool.sql",
  "cloud/http/database-tool-entries.mjs",
  "cloud/http/database-tool-handler.mjs",
  "scripts/cloud-files.mjs",
  "scripts/cloud-data.mjs",
  "scripts/cloud-owner.mjs",
  "scripts/cloud-recovery.mjs",
  "cloud/migrations/0007_search_pagination.sql",
  "cloud/migrations/0008_backup_recovery.sql",
  "cloud/migrations/0009_restic_exports.sql",
  "cloud/migrations/0010_private_identity.sql",
  "cloud/migrations/0011_admission_delivery.sql",
  "cloud/migrations/0012_account_lifecycle.sql",
  "cloud/migrations/0013_restore_access.sql",
  "cloud/identity/lifecycle.mjs",
  "cloud/identity/registration.mjs",
  "cloud/identity/email-authentication.mjs",
  "cloud/identity/restoration.mjs",
  "cloud/identity/read-leases.mjs",
  "scripts/cloud-restore-access.mjs",
  "cloud/identity/access.mjs",
  "cloud/admission/service.mjs",
  "cloud/admission/authority.mjs",
  "cloud/admission/mail.mjs",
  "cloud/admission/mail-templates.mjs",
  "cloud/http/p2-entries.mjs",
  "cloud/http/p2-handler.mjs",
  "cloud/web/access-page.mjs",
  "cloud/web/access-client.js",
  "cloud/web/access.css",
  "scripts/cloud-admin.mjs",
  "cloud/deploy/Caddyfile",
  'cloud/deploy/eremite-cloud-remote-transfer.service',
  'cloud/deploy/eremite-rest-server.service',
  'cloud/deploy/restic-remote-profile.json.example',
  'cloud/deploy/validate-deployment.mjs',
  'cloud/deploy/start-proxy.mjs',
  "cloud/deploy/eremite-cloud-maintenance.slice",
  "cloud/deploy/eremite-cloud-snapshot.service",
  "cloud/deploy/eremite-cloud-snapshot.timer",
  "cloud/deploy/eremite-cloud-transfer.service",
  "cloud/deploy/eremite-cloud-transfer.timer",
  "cloud/deploy/eremite-cloud-check.service",
  "cloud/deploy/eremite-cloud-check.timer",
  "cloud/deploy/eremite-cloud-restore-exercise.service",
  "cloud/deploy/eremite-cloud-restore-exercise.timer",
  "cloud/deploy/prepare-credentials.mjs",
  "cloud/deploy/eremite-cloud.service",
  "cloud/deploy/eremite-caddy.service",
  "cloud/deploy/app.env.example",
  "cloud/deploy/proxy.env.example",

]);
const unifiedBrowserImports = Object.freeze({
  "cloud/web/unified-native.mjs": [],
  "cloud/web/unified-recovery.mjs": [],
  "cloud/web/unified-files.mjs": ["./file-viewer.js"],
  "cloud/web/vendor/local-actions.mjs": [],
  "cloud/web/vendor/workspace-ask.mjs": [],
  "cloud/web/unified-core.mjs": ["./unified-shared.mjs", "./file-viewer.js"],
  "cloud/web/unified-app.mjs": [
    "./replica.mjs",
    "./unified-vault.mjs",
    "./unified-shared.mjs",
    "./unified-inbox-rules.mjs",
    "./unified-core.mjs",
    "./unified-local-actions.mjs",
    "./unified-workspace-ask.mjs",
    "./unified-native.mjs",
    "./unified-files.mjs",
    "./unified-recovery.mjs"
  ],
  "cloud/web/unified-vault.mjs": [
    "./unified-indexed.mjs"
  ],
  "cloud/sync/indexed-replica.mjs": [
    "./replica.mjs"
  ],
  "cloud/sync/replica.mjs": [],
  "src/app/_components/inbox-shared.mjs": []
});
const cloudBrowserAssets = new Set(["cloud/web/device-access.js","cloud/web/vendor/qrcode-generator.js","cloud/web/access-client.js","cloud/web/product-tour.js","cloud/web/product-sky.js","cloud/web/vendor/product-motion.js","cloud/web/pwa.js","cloud/web/service-worker.js","cloud/web/client.js","cloud/web/file-viewer.js","cloud/web/vendor/pdf.mjs","cloud/web/vendor/pdf.worker.mjs"]);
const cloudVendorPins = Object.freeze({"cloud/web/vendor/qrcode-generator.js":"79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c","cloud/web/vendor/qrcode-generator-LICENSE.txt":"3a850fa5f08101db6f40676c2786e10bd2cd5fff7b12ffdf1e0c434d4e49d90c","cloud/web/vendor/pdf.mjs":"e0be3863c23c8af2305b16548febd58e7f8874a460253317d7771cddbc1c0f6d","cloud/web/vendor/pdf.worker.mjs":"0613f41490dd6aaceed7a93fbbd38c85e6d6aa60474b6588c6e7709cfbe18cb3","cloud/web/vendor/pdf-LICENSE.txt":"0d542e0c8804e39aa7f37eb00da5a762149dc682d7829451287e11b938e94594"});
const cloudPinnedPackages = Object.freeze({
  'node_modules/undici': { version: networkClientVersion, resolved: 'https://registry.npmjs.org/undici/-/undici-7.30.4.tgz', integrity: 'sha512-6Rm9gfqCSduFg96dw2p7LwBtT67I8b+5/qYOY9o9+CPdbfs8sEiNvXs7FTn8d7TW5ykMsk+aWE/jIYhDnmNOWg==' },
"node_modules/iconv-lite": {"version":"0.7.0","resolved":"https://registry.npmjs.org/iconv-lite/-/iconv-lite-0.7.0.tgz","integrity":"sha512-cf6L2Ds3h57VVmkZe+Pn+5APsT7FpqJtEhhieDCvrE2MK5Qk9MyffgQyuxQTm6BChfeZNtcOLHp9IcWRVcIcBQ=="},
"node_modules/safer-buffer": {"version":"2.1.2","resolved":"https://registry.npmjs.org/safer-buffer/-/safer-buffer-2.1.2.tgz","integrity":"sha512-YZo3K82SD7Riyi0E1EQPojLz7kpepnSQI9IyPbHHg1XXXevb5dJI7tpyN2ADxGcQbHG7vcyRHk0cbwqcQriUtg=="},
  "node_modules/@next/env": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/env/-/env-16.5.0.tgz",
    "integrity": "sha512-OjJ76ZNpTqioAHu8DI2MEx5J0hmHwaRHq/rN7KHb0HkjNiryFwvcQ+6hg3WrrFaIBrA7CyyeYm0Sbsy2FQw5uA=="
  },
  "node_modules/@next/swc-darwin-arm64": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/swc-darwin-arm64/-/swc-darwin-arm64-16.5.0.tgz",
    "integrity": "sha512-Bi33Vc53rj+ufWkp6cNQJZF0ipyBgSytN1+Be7DMO0z1XQndl51W8t2gVbxAMQCebpaVLbDvUKDSRIkJ+mT96Q=="
  },
  "node_modules/@next/swc-darwin-x64": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/swc-darwin-x64/-/swc-darwin-x64-16.5.0.tgz",
    "integrity": "sha512-FRX4oVXdMblWYQNhJF3/tSd4yDtDIcJs4Kogt50kFoSbz/DnU9QGOAw4Imtv25SPs9o33rP7xcFwRG2o9LlnzQ=="
  },
  "node_modules/@next/swc-linux-arm64-gnu": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/swc-linux-arm64-gnu/-/swc-linux-arm64-gnu-16.5.0.tgz",
    "integrity": "sha512-brm9ei8qi+z3LyWsdZOSjOLxdhq0ohUYL1aDG7ERwawJECCPeejMzVGEVrG6L40A5JHpkARq4gl/PBUzaRizmw=="
  },
  "node_modules/@next/swc-linux-arm64-musl": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/swc-linux-arm64-musl/-/swc-linux-arm64-musl-16.5.0.tgz",
    "integrity": "sha512-FflgsUED69t0wt5+Iu0nnQXEvRYum9A8KvJgZCelvILYMke4W/XkZ/uVBcGvLw29kan/n0jCEhCQ7qsUBovXLg=="
  },
  "node_modules/@next/swc-linux-x64-gnu": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/swc-linux-x64-gnu/-/swc-linux-x64-gnu-16.5.0.tgz",
    "integrity": "sha512-v7d+ytOVCwFs4cFUwkpl0naczJw1WeML23JUUPf5Db7Q0bqGAAh5bmdQJTDyYmCUMkH3x8YY9wVkJCQR35Wmww=="
  },
  "node_modules/@next/swc-linux-x64-musl": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/swc-linux-x64-musl/-/swc-linux-x64-musl-16.5.0.tgz",
    "integrity": "sha512-WPirUqmwM9WcBn7J1hVNrr4/Gfm0XOw1Lgbir2xGYOPEJXSOgIGMdDCIfoQr90VL65SwIZcx3ms+IqJO4xf5Gg=="
  },
  "node_modules/@next/swc-win32-arm64-msvc": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/swc-win32-arm64-msvc/-/swc-win32-arm64-msvc-16.5.0.tgz",
    "integrity": "sha512-xVIZ30JBomw8NbR4EYAAUNtgA62AAvrYA1R4f280tcC/tXspirpg2v/Gj8Q9NPnC5vARwJsC2uGjqTNds2Q8cw=="
  },
  "node_modules/@next/swc-win32-x64-msvc": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/@next/swc-win32-x64-msvc/-/swc-win32-x64-msvc-16.5.0.tgz",
    "integrity": "sha512-oYw8PhjiF/vs0EMowkzmCvkZ906dNI3rnTLt2NipsDVJLBtytyvexUQMHc0koRaSNcteSlMuaiRXhU8y6TZvBw=="
  },
  "node_modules/next": {
    "version": "16.5.0",
    "resolved": "https://registry.npmjs.org/next/-/next-16.5.0.tgz",
    "integrity": "sha512-L3GsRCRxyxzQS7TSkr/rHY65hUg7v/GdHEhyHuXJ0SSFkCTbL492gk2OUUVZc6+2hIUIdn6WTaFuTH+LogRFNw=="
  },
  "node_modules/tslib": {
    "version": "2.9.1",
    "resolved": "https://registry.npmjs.org/tslib/-/tslib-2.9.1.tgz",
    "integrity": "sha512-a4Ux9VKuIMHsOS7ENbEq6hK2ZGYIT27Rtl0E4eD9KqwxhKiQeMZE/9xb3IdYwWaSOyIBQLExhQgXDTYoiCxnWA=="
  },
  "node_modules/@noble/hashes": {
    "version": "1.8.0",
    "resolved": "https://registry.npmjs.org/@noble/hashes/-/hashes-1.8.0.tgz",
    "integrity": "sha512-jCs9ldd7NwzpgXDIf6P3+NrHh9/sD6CQdxHyjQI+h/6rDNo88ypBxxz45UDuZHz9r3tNz7N/VInSVoVdtXEI4A=="
  },
  "node_modules/otpauth": {
    "version": "9.4.1",
    "resolved": "https://registry.npmjs.org/otpauth/-/otpauth-9.4.1.tgz",
    "integrity": "sha512-+iVvys36CFsyXEqfNftQm1II7SW23W1wx9RwNk0Cd97lbvorqAhBDksb/0bYry087QMxjiuBS0wokdoZ0iUeAw=="
  },
  "node_modules/source-map-js": {
    "version": "1.2.2",
    "resolved": "https://registry.npmjs.org/source-map-js/-/source-map-js-1.2.2.tgz",
    "integrity": "sha512-KGj/8Y43x35aZVDtt+J4mK1hoLGHULMYfSkODJNQjNDC3oW1PqPoxMwo0pLUsWM/UEGzON/NxeHywEfNXNP3Vw=="
  }
});
const documentWorkerPackages = ["@napi-rs/canvas","@napi-rs/canvas-android-arm64","@napi-rs/canvas-darwin-arm64","@napi-rs/canvas-darwin-x64","@napi-rs/canvas-linux-arm-gnueabihf","@napi-rs/canvas-linux-arm64-gnu","@napi-rs/canvas-linux-arm64-musl","@napi-rs/canvas-linux-riscv64-gnu","@napi-rs/canvas-linux-x64-gnu","@napi-rs/canvas-linux-x64-musl","@napi-rs/canvas-win32-arm64-msvc","@napi-rs/canvas-win32-x64-msvc","@rgrove/parse-xml","core-util-is","immediate","inherits","isarray","jszip","lie","pako","pdfjs-dist","process-nextick-args","readable-stream","safe-buffer","setimmediate","string_decoder","util-deprecate"];
const aiPackages = new Set(["node_modules/@ai-sdk/gateway","node_modules/@ai-sdk/openai-compatible","node_modules/@ai-sdk/provider","node_modules/@ai-sdk/provider-utils","node_modules/@standard-schema/spec","node_modules/@vercel/oidc","node_modules/@workflow/serde","node_modules/ai","node_modules/eventsource-parser","node_modules/json-schema","node_modules/undici","node_modules/zod"]);
const frameworkPackages = /^node_modules\/(?:@next\/[^/]+|@swc\/helpers|@img\/[^/]+|@emnapi\/runtime|next|react|react-dom|loose-envify|js-tokens|scheduler|tslib|baseline-browser-mapping|caniuse-lite|postcss|nanoid|picocolors|source-map-js|styled-jsx|client-only|sharp|detect-libc|semver)$/u;

function assertPlainPath(filename, root) {
  const absolute = path.resolve(filename);
  const boundary = path.resolve(root);
  const relative = path.relative(boundary, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw failure('cloud_build_path_invalid');
  for (let current = absolute;;) {
    const info = lstatSync(current);
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) throw failure('cloud_build_path_invalid');
    // Native path comparison handles Windows separator/case spellings. Never
    // realpath the boundary: that would hide a symlink that must be rejected.
    if (path.relative(boundary, current) === '') break;
    const parent = path.dirname(current);
    if (parent === current) throw failure('cloud_build_path_invalid');
    current = parent;
  }
}

export function validateCloudDependencyLock(projectRoot) {
  const manifest = JSON.parse(readFileSync(path.join(projectRoot, 'cloud/package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(path.join(projectRoot, 'cloud/package-lock.json'), 'utf8'));
  const original = JSON.parse(readFileSync(path.join(projectRoot, 'package-lock.json'), 'utf8'));
  if (manifest.type !== 'module' || manifest.private !== true || manifest.scripts || manifest.devDependencies || manifest.engines?.node !== cloudNodeVersion
    || JSON.stringify(manifest.overrides) !== JSON.stringify({'source-map-js':'1.2.2','undici':'$undici'})
    || JSON.stringify(Object.entries(manifest.dependencies ?? {}).sort()) !== JSON.stringify([["@ai-sdk/openai-compatible","3.0.53"],["@rgrove/parse-xml","5.0.0"],["ai","7.0.107"],["iconv-lite","0.7.0"],["jszip","3.10.1"],["next",cloudFrameworkVersion],["otpauth","9.4.1"],["pdfjs-dist","6.2.108"],["react","18.3.1"],["react-dom","18.3.1"],["undici",networkClientVersion],["zod","4.6.7"]])
    || lock.lockfileVersion !== 3 || lock.packages[''].name !== manifest.name) throw failure('cloud_dependency_boundary');
  for (const [name, metadata] of Object.entries(lock.packages)) {
    if (!name) continue;
    // Cloud installs only the Next graph, so npm hoists Next's Sharp package and
    // its platform bindings. The Local tree nests those exact bytes under Next
    // because File Converter Core has its own, independently accepted Sharp.
    const nextSharp = /^node_modules\/(?:sharp|@img\/sharp-[^/]+)$/u.test(name)
      ? original.packages['node_modules/next/' + name] : undefined;
    const approved = cloudPinnedPackages[name] ?? nextSharp ?? original.packages[name];
    if ((!frameworkPackages.test(name) && !aiPackages.has(name) && !documentWorkerPackages.some(pkg=>name==="node_modules/"+pkg) && !Object.hasOwn(cloudPinnedPackages,name)) || !approved || metadata.link || !metadata.integrity?.startsWith('sha512-')
      || ['version', 'resolved', 'integrity'].some(key => metadata[key] !== approved[key])) throw failure('cloud_dependency_boundary');
  }
  return lock;
}

export function checkCloudImports(snapshotRoot, parse) {
  for (const [name, expected] of Object.entries(cloudVendorPins)) if (sha256(readFileSync(path.join(snapshotRoot,name))) !== expected) throw failure('cloud_vendor_asset_changed');
  const actionsAsset = JSON.parse(readFileSync(path.join(snapshotRoot, 'cloud/web/vendor/local-actions-build.json'), 'utf8'));
  for (const [name, hash] of [['local-actions.mjs', actionsAsset.sha256], ['local-actions-LICENSE.txt', actionsAsset.licenseSha256]]) {
    if (actionsAsset.version !== 1 || sha256(readFileSync(path.join(snapshotRoot, 'cloud/web/vendor', name))) !== hash)
      throw failure('cloud_shared_actions_asset_changed');
  }
  const askAsset=JSON.parse(readFileSync(path.join(snapshotRoot,'cloud/web/vendor/workspace-ask-build.json'),'utf8'));
  for (const [name, digest] of [['workspace-ask.mjs',askAsset.sha256],['LICENSE.workspace-ask.txt',askAsset.licenseSha256]]) {
    if (askAsset.version!==1||sha256(readFileSync(path.join(snapshotRoot,'cloud/web/vendor',name)))!==digest)throw failure('cloud_shared_ai_asset_changed');
  }
  const aiBuild=JSON.parse(readFileSync(path.join(snapshotRoot,'cloud/ai/shared/build.json'),'utf8'));
  const expectedAiInputs=cloudInputs.filter(name=>name.startsWith('cloud/ai/shared/')&&name.endsWith('.mjs'));
  if(Object.keys(aiBuild).length!==expectedAiInputs.length||expectedAiInputs.some(name=>sha256(readFileSync(path.join(snapshotRoot,name)))!==aiBuild[name]?.sha256))
    throw failure('cloud_shared_ai_asset_changed');
  const allowed = new Set(cloudInputs.filter(name => /\.(?:mjs|js)$/u.test(name) && !cloudBrowserAssets.has(name) && !Object.hasOwn(unifiedBrowserImports,name)).map(name => path.resolve(snapshotRoot, name)));
  const browserModules = ['cloud/web/device-access.js','cloud/web/access-client.js','cloud/web/product-tour.js','cloud/web/product-sky.js','cloud/web/client.js','cloud/web/file-viewer.js','cloud/web/pwa.js','cloud/web/service-worker.js',...Object.keys(unifiedBrowserImports)].filter(name=>cloudInputs.includes(name)).map(name=>path.resolve(snapshotRoot,name));
  const builtins = new Set(['node:fs', 'node:crypto', 'node:os', 'node:path', 'node:url', 'node:sqlite', 'node:net']);
  for (const filename of [...allowed,...browserModules]) {
    const tree = parse(readFileSync(filename, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' });
    const check = value => {
      if (typeof value !== 'string') throw failure('cloud_import_boundary');
      const resolved=value.startsWith('.')?path.resolve(path.dirname(filename),value):null;
      const operational=filename.startsWith(path.join(snapshotRoot,'cloud/ops')+path.sep)||filename.startsWith(path.join(snapshotRoot,'scripts')+path.sep)||filename.startsWith(path.join(snapshotRoot,'cloud/deploy')+path.sep);
      if([path.join(snapshotRoot,'cloud/ai/credentials.mjs'),path.join(snapshotRoot,'cloud/runtime/native-executor-config.mjs'),path.join(snapshotRoot,'cloud/runtime/review-registration-config.mjs')].includes(resolved) && filename!==path.join(snapshotRoot,'scripts/cloud-start.mjs')) throw failure('cloud_operational_authority_boundary');
      if (resolved === path.join(snapshotRoot, 'cloud/runtime/windows-private-file.mjs') && filename !== path.join(snapshotRoot, 'cloud/ai/credentials.mjs')) throw failure('cloud_operational_authority_boundary');
      const dataAuthority=['scripts/cloud-restore-access.mjs','scripts/cloud-admin.mjs','scripts/cloud-start.mjs','scripts/cloud-backup.mjs','scripts/cloud-files.mjs','scripts/cloud-owner.mjs','scripts/cloud-data.mjs','scripts/cloud-recovery.mjs','cloud/ops/backup.mjs','cloud/ops/restore.mjs','cloud/ops/restic.mjs','cloud/ops/maintenance.mjs'];
      if(resolved===path.join(snapshotRoot,'cloud/runtime/data.mjs')&&!dataAuthority.some(name=>filename===path.join(snapshotRoot,name)))throw failure('cloud_operational_authority_boundary');
      if(resolved?.startsWith(path.join(snapshotRoot,'cloud/deploy')+path.sep)&&!operational)throw failure('cloud_operational_authority_boundary');
       if(resolved?.startsWith(path.join(snapshotRoot,'cloud/ops')+path.sep)&&!operational)throw failure('cloud_operational_authority_boundary');
      // cloud/scripts_boundary: business code cannot import process/maintenance launchers.
      if(resolved?.startsWith(path.join(snapshotRoot,'scripts')+path.sep)&&!operational)throw failure('cloud_operational_authority_boundary');
      if(value==='node:fs/promises'&&filename===path.join(snapshotRoot,'cloud/ops/backup.mjs'))return;
      if(value==='node:path'&&filename===path.join(snapshotRoot,'src/modules/viewer/format-rules.mjs'))return;
      if (browserModules.includes(filename)) {
        const relative = path.relative(snapshotRoot, filename).split(path.sep).join('/');
        const imports = unifiedBrowserImports[relative] ?? ['./file-viewer.js','./pdf.mjs'];
        if (imports.includes(value)) return;
        throw failure('cloud_browser_import_boundary');
      }
      if (value==='node:fs/promises' && filename===path.join(snapshotRoot,'cloud/runtime/file-storage.mjs')) return;
      if (['node:module','node:fs/promises','node:path','pdfjs-dist/legacy/build/pdf.mjs'].includes(value) && filename===path.join(snapshotRoot,'src/platform/files/document-pdf.mjs'))return;
      if (['node:stream','node:stream/promises','node:zlib','jszip'].includes(value) && filename===path.join(snapshotRoot,'src/platform/files/document-zip.mjs'))return;
      if (value==='@rgrove/parse-xml' && filename===path.join(snapshotRoot,'src/platform/files/document-docx.mjs'))return;
      if (value==='node:zlib' && filename===path.join(snapshotRoot,'cloud/modules/file-preview.mjs')) return;
      if (value==='iconv-lite' && filename===path.join(snapshotRoot,'src/modules/inbox/text-editing-rules.mjs')) return;
      if (builtins.has(value)) {
        const metadataOwner=filename.startsWith(path.join(snapshotRoot,'cloud/modules')+path.sep)||filename.startsWith(path.join(snapshotRoot,'src/modules')+path.sep)||filename===path.join(snapshotRoot,'src/platform/shared/normalization-rules.mjs');
        if(metadataOwner && value!=='node:crypto') throw failure('cloud_import_boundary');
        if(value==='node:sqlite' && !['cloud/runtime/data.mjs','cloud/ops/maintenance.mjs'].some(name=>filename===path.join(snapshotRoot,name))) throw failure('cloud_import_boundary');
        return;
      }
      if (value === 'node:util' && filename === path.join(snapshotRoot,'cloud/ai/shared/runtime-engine.mjs')) return;
      if (value === 'ai' && filename === path.join(snapshotRoot,'cloud/ai/shared/runtime-engine.mjs')) return;
      if (value === 'undici' && ['cloud/admission/mail-resend.mjs','cloud/ai/handler.mjs','cloud/ai/shared/provider-engine.mjs'].some(name => filename === path.join(snapshotRoot,name))) return;
      if (value === '@ai-sdk/openai-compatible' && filename === path.join(snapshotRoot,'cloud/ai/shared/provider-engine.mjs')) return;
      if (value === 'zod' && ['cloud/ai/handler.mjs','cloud/ai/workspace-host.mjs','cloud/ai/shared/draft-policy.mjs','cloud/ai/shared/update-policy.mjs','cloud/ai/shared/document-session.mjs','cloud/ai/shared/document-runtime.mjs'].some(name=>filename===path.join(snapshotRoot,name))) return;
      if (value === 'otpauth' && filename === path.join(snapshotRoot,'cloud/identity/identity.mjs')) return;
      if (value === 'node:v8' && filename === path.join(snapshotRoot,'scripts/cloud-start.mjs')) return;
      // The foundation lease uses bounded OS process-identity inspection only.
      if (value === 'node:child_process' && ['cloud/runtime/data.mjs', 'cloud/runtime/managed-native-tools.mjs', 'cloud/runtime/windows-private-file.mjs', 'scripts/cloud-start.mjs','cloud/ops/restic.mjs','cloud/ops/maintenance.mjs','cloud/deploy/start-proxy.mjs'].some(name => filename === path.join(snapshotRoot, name))) return;
      if (['node:http','node:https'].includes(value) && filename === path.join(snapshotRoot,'cloud/ops/restic-transport.mjs')) return;
      if (['node:https','node:stream','node:stream/promises'].includes(value) && filename===path.join(snapshotRoot,'cloud/runtime/managed-native-tools.mjs')) return;
      if (value === 'node:string_decoder' && filename === path.join(snapshotRoot,'cloud/deploy/start-proxy.mjs')) return;
      if (value.startsWith('.') && allowed.has(path.resolve(path.dirname(filename), value))) return;
      throw failure('cloud_import_boundary');
    };
    const visit = node => {
      if (!node || typeof node !== 'object') return;
      if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) && node.source) {
        check(node.source.value);
        if(typeof node.source.value==='string' && path.resolve(path.dirname(filename),node.source.value)===path.join(snapshotRoot,'cloud/identity/access.mjs') &&
          (node.type!=='ImportDeclaration'||node.specifiers.some(specifier=>specifier.type!=='ImportSpecifier'||!['assertPlatformAdmin','createAccountAdministration',...(filename===path.join(snapshotRoot,'scripts/cloud-admin.mjs')?['createPlatformMaintenance']:[])].includes(specifier.imported?.name??specifier.imported?.value))))throw failure('cloud_operational_authority_boundary');
        if(typeof node.source.value==='string'&&path.resolve(path.dirname(filename),node.source.value)===path.join(snapshotRoot,'cloud/identity/restoration.mjs')){
          const permitted=['assertRestoredAccessReady',...(['cloud/identity/identity.mjs','cloud/identity/access.mjs'].some(name=>filename===path.join(snapshotRoot,name))?['bindRestorationKeyring']:[]),...(filename===path.join(snapshotRoot,'cloud/ops/restore.mjs')?['restorationCapabilityTables','settleRestoredCapabilities','inspectRestoredCapabilities']:[]),...(filename===path.join(snapshotRoot,'scripts/cloud-restore-access.mjs')?['captureCurrentSecurityState','releaseRestoredAccess']:[])];
          if(node.type!=='ImportDeclaration'||node.specifiers.some(specifier=>specifier.type!=='ImportSpecifier'||!permitted.includes(specifier.imported?.name??specifier.imported?.value)))throw failure('cloud_operational_authority_boundary');
        }
        const fileOperationalNames=['createCloudFileMaintenance','createCloudFileSnapshotReader','settleRestoredCloudFiles','fileRestorationTables','cloudFileReservedBytes'];
        if(typeof node.source.value==='string'&&path.resolve(path.dirname(filename),node.source.value)===path.join(snapshotRoot,'cloud/modules/files.mjs')&&!filename.startsWith(path.join(snapshotRoot,'cloud/ops')+path.sep)&&!filename.startsWith(path.join(snapshotRoot,'scripts')+path.sep)&&(node.type!=='ImportDeclaration'||node.specifiers.some(specifier=>specifier.type!=='ImportSpecifier'||fileOperationalNames.includes(specifier.imported?.name??specifier.imported?.value))))throw failure('cloud_operational_authority_boundary');
        
        if (typeof node.source.value==='string' && node.source.value.endsWith('/identity.mjs') &&
            (node.type!=='ImportDeclaration' || node.specifiers.some(specifier=>specifier.type!=='ImportSpecifier' || ![...['createIdentity','assertCloudContext'],...(filename===path.join(snapshotRoot,'scripts/cloud-owner.mjs')?['createOwnerMaintenance']:[]),...(filename===path.join(snapshotRoot,'cloud/ops/restore.mjs')?['createIdentityRestoration','identityRestorationTables','inspectRestoredCloudIdentity']:[])].includes(specifier.imported?.name ?? specifier.imported?.value)))) throw failure('cloud_operational_authority_boundary');
      }
      if (node.type === 'ImportExpression') {
        const value=node.source?.type==='Literal'?node.source.value:undefined;
        check(value);
        if(value.endsWith('/identity.mjs')) throw failure('cloud_operational_authority_boundary');
        if(value.endsWith('/restoration.mjs')) throw failure('cloud_operational_authority_boundary');
        if(value.endsWith('/access.mjs')) throw failure('cloud_operational_authority_boundary');
        if(typeof value==='string'&&path.resolve(path.dirname(filename),value)===path.join(snapshotRoot,'cloud/modules/files.mjs')&&!filename.startsWith(path.join(snapshotRoot,'cloud/ops')+path.sep)&&!filename.startsWith(path.join(snapshotRoot,'scripts')+path.sep))throw failure('cloud_operational_authority_boundary');
      }
      if (node.type === 'Identifier' && node.name === 'require') throw failure('cloud_import_boundary');
      if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && ['require', 'eval', 'Function'].includes(node.callee.name)) throw failure('cloud_import_boundary');
      if (node.type === 'NewExpression' && node.callee?.name === 'Function') throw failure('cloud_import_boundary');
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    };
    visit(tree);
  }
}

function run(args, cwd, environment) {
  const result = spawnSync(process.execPath, args, { cwd, env: environment, stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) throw failure('cloud_build_command_failed');
}

// Seed a disposable npm cache with only the lock's exact content-addressed tarballs.
// npm, rather than a project-specific resolver, installs the dependency graph.
function seedOfflineCache(lock, destination) {
  const requested=process.env.EREMITE_CLOUD_NPM_CACHE;
  if(requested!==undefined && (typeof requested!=='string'||!path.isAbsolute(requested)||requested.includes('\0')||requested.split(/[\\/]/u).some(part=>part==='.'||part==='..')))throw failure('cloud_dependency_cache_invalid');
  const source=path.resolve(requested??(process.platform === 'win32' ? path.join(homedir(), 'AppData', 'Local', 'npm-cache') : path.join(homedir(), '.npm')));
  assertPlainPath(source,path.parse(source).root);
  if(!lstatSync(source).isDirectory())throw failure('cloud_dependency_cache_invalid');
  for (const metadata of Object.values(lock.packages)) {
    if (!metadata.integrity || metadata.os && !metadata.os.includes(process.platform) || metadata.cpu && !metadata.cpu.includes(process.arch)) continue;
    const hex = Buffer.from(metadata.integrity.slice('sha512-'.length), 'base64').toString('hex');
    const relative = path.join('_cacache/content-v2/sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
    const input = path.join(source, relative);
    if (!existsSync(input)) { if (metadata.optional) continue; throw failure('cloud_dependency_cache_missing'); }
    assertPlainPath(input,source);
    if (!lstatSync(input).isFile() || lstatSync(input).isSymbolicLink() || lstatSync(input).nlink!==1) throw failure('cloud_dependency_cache_invalid');
    const output = path.join(destination, relative);
    mkdirSync(path.dirname(output), { recursive: true });
    copyFileSync(input, output);
  }
}

export async function buildCloud(projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')) {
  cloudEnvironment(); // Reject an explicit Local/unknown target before creating build directories.
  projectRoot = realpathSync(projectRoot);
  const output = path.join(projectRoot, '.next-cloud');
  if (existsSync(output)) verifyCloudArtifact(output); // Never replace an unknown directory.
  const lock = validateCloudDependencyLock(projectRoot);
  for (const relative of [...cloudInputs, 'scripts/cloud-start.mjs']) assertPlainPath(path.join(projectRoot, relative), projectRoot);
  const temporaryParent = realpathSync(tmpdir());
  const temporary = mkdtempSync(path.join(temporaryParent, 'eremite-cloud-build-'));
  const snapshot = path.join(temporary, 'snapshot');
  let publication;
  try {
    mkdirSync(snapshot);
    const inputHashes = {};
    for (const relative of cloudInputs) {
      const destination = path.join(snapshot, relative);
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(path.join(projectRoot, relative), destination);
      inputHashes[relative] = sha256(readFileSync(destination));
    }
    const project = path.join(snapshot, 'cloud');
    const cache = path.join(temporary, 'npm-cache');
    mkdirSync(cache);
    seedOfflineCache(lock, cache);
    const emptyConfig = path.join(temporary, 'empty.npmrc');
    writeFileSync(emptyConfig, '');
    const globalConfig = path.join(temporary, 'global.npmrc');
    writeFileSync(globalConfig, '');
    const environment = cloudEnvironment({ SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec }, temporary);
    const npmCli = process.platform==='linux' ? path.resolve(path.dirname(process.execPath),'../lib/node_modules/npm/bin/npm-cli.js') : path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    if (!existsSync(npmCli)) throw failure('cloud_npm_unavailable');
    run([npmCli, 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--update-notifier=false', `--cache=${cache}`, `--userconfig=${emptyConfig}`, `--globalconfig=${globalConfig}`, `--logs-dir=${path.join(temporary, 'npm-logs')}`], project, environment);
    // Shared pure rules sit above the Cloud app. Install their exact locked
    // dependencies in the snapshot's ancestor lookup path, without symlinks or
    // access to the original workspace node_modules.
    const sharedPackages = ['iconv-lite','safer-buffer','@rgrove/parse-xml','jszip','pako','lie','immediate',
      'readable-stream','core-util-is','inherits','isarray','process-nextick-args','safe-buffer','setimmediate','string_decoder','util-deprecate'];
    for (const name of sharedPackages) {
      const installed=path.join(project,'node_modules',name);
      assertPlainPath(installed,snapshot);
      cpSync(installed,path.join(snapshot,'node_modules',name),{recursive:true,errorOnExist:true});
    }
    const requireFromCloud = createRequire(path.join(project, 'package.json'));
    const { parse } = requireFromCloud('next/dist/compiled/acorn');
    checkCloudImports(snapshot, parse);
    const binding = process.platform === 'win32' && process.arch === 'x64' ? '@next/swc-win32-x64-msvc'
      : process.platform === 'linux' && process.arch === 'x64' ? `@next/swc-linux-x64-${process.report.getReport().header.glibcVersionRuntime ? 'gnu' : 'musl'}` : null;
    if (!binding) throw failure('cloud_build_platform_unsupported');
    try { run(['--input-type=module', '-e', "import { createRequire } from 'node:module'; createRequire(process.cwd() + '/package.json')(process.argv[1]);", binding], project, environment); } catch { throw failure('cloud_build_binding_missing'); }
    const dataRoot = path.join(temporary, 'build-data');
    mkdirSync(dataRoot);
    Object.assign(environment, { EREMITE_DATA_DIR: dataRoot, EREMITE_DATASET_ID: randomUUID(), NEXT_DISABLE_SWC_WASM: '1' });
    run(['--input-type=module', '-e', `const data=await import(${JSON.stringify(pathToFileURL(path.join(project, 'runtime/data.mjs')).href)});data.provisionCloudRoot();data.initializeCloudRoot();`], project, environment);
    run([requireFromCloud.resolve('next/dist/bin/next'), 'build'], project, environment);
    const dist = path.join(project, '.next');
    for (const relative of Object.keys(artifactFiles(dist)).filter(name => name.endsWith('.nft.json'))) {
      const tracePath = path.join(dist, relative);
      const trace = JSON.parse(readFileSync(tracePath, 'utf8'));
      for (const entry of trace.files) {
        const traced = path.resolve(path.dirname(tracePath), entry);
        assertPlainPath(traced, snapshot);
        const traceRelative = path.relative(snapshot, traced).split(path.sep).join('/');
        if (!traceRelative.startsWith('cloud/.next/') && !traceRelative.startsWith('cloud/node_modules/') && !sharedPackages.some(name=>traceRelative.startsWith('node_modules/'+name+'/')) && !cloudInputs.includes(traceRelative)) throw failure('cloud_trace_boundary');
      }
    }
    const standalone = path.join(dist, 'standalone');
    const generatedServer = path.join(standalone, 'cloud/server.js');
    if (!existsSync(generatedServer)) throw failure('cloud_standalone_layout_invalid');
    if (existsSync(path.join(dist, 'static'))) cpSync(path.join(dist, 'static'), path.join(standalone, 'cloud/.next/static'), { recursive: true, errorOnExist: true });
    for (const relative of cloudInputs.filter(name => name.startsWith('cloud/admission/') || name.startsWith('cloud/ops/') || name.startsWith('cloud/deploy/') || name.startsWith('cloud/modules/') || name.startsWith('cloud/web/') || name.startsWith('src/modules/') || name === 'src/platform/shared/normalization-rules.mjs' || name.startsWith('src/platform/files/') || name.startsWith('cloud/runtime/') || name.startsWith('cloud/identity/') || name.startsWith('cloud/ai/') || name.startsWith('cloud/http/') || name.startsWith('cloud/sync/') || name === 'src/app/_services/inbox-outcomes.mjs' || name === 'src/app/styles.css' || name === 'src/app/_components/inbox-shared.mjs' || name.startsWith('cloud/migrations/') || name === 'src/platform/runtime/target.mjs' || name === 'cloud/THIRD-PARTY-NOTICES.md')) {
      mkdirSync(path.dirname(path.join(standalone, relative)), { recursive: true });
      copyFileSync(path.join(snapshot, relative), path.join(standalone, relative));
    }
    // The disposable document process runs above the Next app. Its dependencies
    // are copied only from the offline, lock-verified install.
    for (const name of documentWorkerPackages) {
      const installed=path.join(project,'node_modules',name);
      if(!existsSync(installed))continue;
      assertPlainPath(installed,snapshot);
      const destination = path.join(standalone,'node_modules',name);
      mkdirSync(path.dirname(destination),{recursive:true});
      cpSync(installed,destination,{recursive:true,errorOnExist:true});
    }
    // Public browser bundles come only from the same locked snapshot install.
    for (const [pkg, name] of [['react','unified-react'],['react-dom','unified-react-dom']]) {
      for (const [relative, suffix] of [['umd/'+pkg+'.production.min.js','.js'],['LICENSE','-LICENSE.txt']]) {
        const bundled = path.join(project, 'node_modules', pkg, relative);
        assertPlainPath(bundled, snapshot);
        copyFileSync(bundled, path.join(standalone, 'cloud/web/vendor', name + suffix));
      }
    }
    mkdirSync(path.join(standalone, 'scripts'), { recursive: true });
    for (const relative of cloudInputs.filter(name=>name.startsWith('scripts/'))) { mkdirSync(path.dirname(path.join(standalone,relative)),{recursive:true}); copyFileSync(path.join(snapshot,relative),path.join(standalone,relative)); }
    const prelude = `import { guardCloudArtifact } from '../scripts/cloud-start.mjs';\ntry { await guardCloudArtifact(new URL('../', import.meta.url)); } catch (error) { console.error(error.code ?? 'cloud_start_rejected'); process.exit(1); }\n`;
    writeFileSync(generatedServer, prelude + readFileSync(generatedServer, 'utf8'));
    writeFileSync(path.join(standalone, 'package.json'), JSON.stringify({ private: true, type: 'module' }) + '\n');
    writeFileSync(path.join(standalone, 'server.js'), "import './cloud/server.js';\n");
    const files = artifactFiles(standalone);
    const manifest = {
      formatVersion: 1, deploymentFormatVersion: 1, target: 'cloud', phase: cloudInputs.includes('cloud/web/service-worker.js')?'P3-P4':'P3-FILES', schemaLineage: 'eremite-cloud-v1',
      node: process.versions.node, openssl: process.versions.openssl, sqlite: process.versions.sqlite, platform: process.platform, arch: process.arch,
      next: cloudFrameworkVersion, buildId: readFileSync(path.join(dist, 'BUILD_ID'), 'utf8').trim(),
      sourceSha256: sha256(JSON.stringify(inputHashes)), cloudLockSha256: inputHashes['cloud/package-lock.json'],
      artifactSha256: sha256(JSON.stringify(Object.entries(files).sort())), files,
    };
    writeFileSync(path.join(standalone, 'build-info.json'), JSON.stringify(manifest, null, 2) + '\n');
    verifyCloudArtifact(standalone);
    publication = path.join(projectRoot, `.next-cloud-build-${randomUUID()}`);
    cpSync(standalone, publication, { recursive: true, errorOnExist: true });
    verifyCloudArtifact(publication);
    let previous;
    if (existsSync(output)) {
      verifyCloudArtifact(output);
      previous = path.join(projectRoot, '.next-cloud-previous-' + randomUUID());
      renameSync(output, previous);
    }
    try {
      renameSync(publication, output);
      publication = undefined;
    } catch (error) {
      if (previous && !existsSync(output)) renameSync(previous, output);
      throw error;
    }
    if (previous) { verifyCloudArtifact(previous); rmSync(previous, { recursive: true }); }
    console.log(`Cloud standalone built: ${manifest.artifactSha256}`);
    return manifest;
  } finally {
    if (publication && path.dirname(publication) === projectRoot) rmSync(publication, { recursive: true, force: true });
    if (path.dirname(temporary) === temporaryParent && path.basename(temporary).startsWith('eremite-cloud-build-')) rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await buildCloud(); }
  catch (error) { console.error(error.code ?? 'cloud_build_rejected'); process.exitCode = 1; }
}
