import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.dirname(fileURLToPath(import.meta.url));
const snapshot = path.dirname(project);

export default {
  output: 'standalone',
  distDir: '.next',
  outputFileTracingRoot: snapshot,
  turbopack: { root: snapshot },
  agentRules: false,
  poweredByHeader: false,
  compress: false,
  // Bundle the locked client into Next's handlers. Externalizing it creates a
  // Turbopack junction, while the standalone artifact requires physical files.
  serverExternalPackages: [],
  outputFileTracingIncludes: { '/*': ['./node_modules/otpauth/**', './node_modules/@noble/hashes/**', './node_modules/undici/**', '../node_modules/iconv-lite/**', '../node_modules/safer-buffer/**'] },
  images: { unoptimized: true },
  cacheComponents: false,
  experimental: { isrFlushToDisk: false },
};
