import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { assertBuildSnapshot } from './scripts/build-snapshot.mjs';

const nextConfig: NextConfig = {
  // Development and production must never rewrite the same runtime chunks.
  distDir: process.env.EREMITE_NEXT_DIST_DIR ?? (process.env.NODE_ENV === "development" ? ".next-dev" : ".next"),
  outputFileTracingRoot: process.cwd(),
  turbopack: { root: process.cwd() },
  // Keep Next's generated agent rules and upgrade reminders out of the tracked guide.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The local smoke harness uses the loopback address while the dev server advertises localhost.
  allowedDevOrigins: ["127.0.0.1"],
  // Originals and previews use Eremite's guarded file routes.
  images: { unoptimized: true },
  cacheComponents: false,
  // Server-side PDF validation must load the installed Node build directly;
  // bundling pdfjs into a Next server chunk breaks its worker/module resolution.
  serverExternalPackages: ["pdfjs-dist/legacy/build/pdf.mjs", "undici"],
  outputFileTracingIncludes: { '/api/ai': ['./src/platform/files/document-*.mjs', './node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', './node_modules/pdfjs-dist/cmaps/**', './node_modules/pdfjs-dist/standard_fonts/**', './node_modules/jszip/**', './node_modules/@rgrove/parse-xml/**'] },
};

export default function config(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_BUILD) assertBuildSnapshot();
  return nextConfig;
}
