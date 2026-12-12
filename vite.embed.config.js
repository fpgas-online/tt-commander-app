// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026, fpgas.online contributors

import suidPlugin from '@suid/vite-plugin';
import child from 'child_process';
import path from 'path';
import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';

/** The REPL's chunk: its file name, and what the entry asks for again after a failed load. */
const REPL_CHUNK = 'tt-commander-embed-ReplPanel.js';

/**
 * Fails the build unless the chunk the entry asks for is the chunk that was
 * written: a rename of one without the other would only show as a REPL tab that
 * does not load, in a visitor's browser.
 */
const replChunkCheck = {
  name: 'repl-chunk-check',
  generateBundle(_options, bundle) {
    const entry = bundle['tt-commander-embed.js'];
    const chunk = bundle[REPL_CHUNK];
    if (!entry || entry.type !== 'chunk')
      throw new Error('the entry tt-commander-embed.js was not written');
    if (!chunk || chunk.type !== 'chunk')
      throw new Error(`the REPL chunk ${REPL_CHUNK} was not written`);
    if (!entry.dynamicImports.includes(REPL_CHUNK)) {
      throw new Error(
        `the entry does not load ${REPL_CHUNK}: it loads ${entry.dynamicImports.join(', ') || 'nothing'}`,
      );
    }
    if (!entry.code.includes(`"${REPL_CHUNK}`) && !entry.code.includes(`\`${REPL_CHUNK}?retry=`)) {
      throw new Error(`the entry's retry does not ask for ${REPL_CHUNK}`);
    }
  },
};

const commitHash = child.execSync('git rev-parse --short HEAD').toString().trim();

/** Library build of the Commander for embedding in tinytapeout.fpgas.online pages. */
export default defineConfig({
  plugins: [suidPlugin(), solidPlugin(), replChunkCheck],

  resolve: {
    alias: {
      '~': path.resolve(__dirname, './src'),
    },
  },

  define: {
    // LazyReplPanel asks for this file again, under a new address, when it failed to load.
    __REPL_CHUNK__: JSON.stringify(REPL_CHUNK),
    __COMMIT_HASH__: JSON.stringify(commitHash),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    // Vite leaves `process.env.NODE_ENV` alone in library mode (it expects the
    // consumer's bundler to define it); the embed is loaded straight from a
    // <script type="module">, where a bare `process` reference is a ReferenceError.
    'process.env.NODE_ENV': JSON.stringify('production'),
  },

  // The host page owns its own favicon/assets; a lib build should not copy public/.
  publicDir: false,

  build: {
    outDir: 'dist/embed',
    emptyOutDir: true,
    // The bundle is minified and inlines every dependency; without a map a
    // host-page stack trace is unreadable.
    sourcemap: true,
    cssCodeSplit: false,
    lib: {
      entry: path.resolve(__dirname, 'src/embed.tsx'),
      name: 'TTCommander',
      formats: ['es'],
      fileName: () => 'tt-commander-embed.js',
    },
    rollupOptions: {
      // The REPL chunk imports what it shares with the entry from the entry itself.
      // Without this Rollup keeps the entry's exports exactly as written, so it
      // makes the entry a stub that loads a second file first: one more round trip.
      preserveEntrySignatures: 'allow-extension',
      output: {
        assetFileNames: 'tt-commander-embed.[ext]',
        // Chunks load next to the entry, named so that release-embed.yml can pack them.
        chunkFileNames: (chunk) =>
          chunk.name === 'ReplPanel' ? REPL_CHUNK : 'tt-commander-embed-[name].js',
      },
    },
  },
});
