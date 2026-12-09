#!/usr/bin/env node
/**
 * Bundles the Preact SPA in web/ into web/dist/, which the server serves as static files.
 *
 *   node scripts/build-web.mjs            one-shot production build
 *   node scripts/build-web.mjs --watch    rebuild on change (dev)
 *
 * Outputs: web/dist/app.js (+ .map), web/dist/style.css (+ .map), web/dist/index.html
 *
 * A strict CSP (`script-src 'self'; style-src 'self'`) is served in front of this bundle, so
 * nothing here may emit an inline <script> or inline style block.
 */
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const webDir = join(root, 'web');
const outDir = join(webDir, 'dist');
const watch = process.argv.includes('--watch');

await mkdir(outDir, { recursive: true });

/** Copies the static HTML shell after every successful build. */
const copyHtml = {
  name: 'copy-html',
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length > 0) return;
      await copyFile(join(webDir, 'index.html'), join(outDir, 'index.html'));
    });
  },
};

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: {
    // Keys are output basenames: app.js and style.css.
    app: join(webDir, 'src', 'main.tsx'),
    style: join(webDir, 'src', 'style.css'),
  },
  outdir: outDir,
  bundle: true,
  minify: true,
  sourcemap: true,
  target: 'es2022',
  format: 'esm',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  splitting: false,
  treeShaking: true,
  charset: 'utf8',
  legalComments: 'none',
  loader: { '.svg': 'dataurl', '.woff2': 'file' },
  define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
  logLevel: 'info',
  plugins: [copyHtml],
  metafile: true,
};

async function report() {
  const names = (await readdir(outDir)).sort();
  const lines = [];
  for (const name of names) {
    const s = await stat(join(outDir, name));
    lines.push(`  ${name.padEnd(18)} ${(s.size / 1024).toFixed(1).padStart(8)} KB`);
  }
  console.log(`built ${relative(root, outDir)}/\n${lines.join('\n')}`);
}

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('watching web/ for changes...');
} else {
  await esbuild.build(options);
  await report();
}
