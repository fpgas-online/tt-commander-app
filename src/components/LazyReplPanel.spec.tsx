// @vitest-environment jsdom
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026, fpgas.online contributors

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { TTBoardDevice } from '~/ttcontrol/TTBoardDevice';

// The chunk's loading is what is under test, so the panel itself is a stub, and
// reading it from the loaded module fails while `failures` is above zero: what
// the page sees when the chunk's file does not arrive.
const chunk = vi.hoisted(() => ({ failures: 0, reads: 0 }));
vi.mock('./ReplPanel', () => ({
  get ReplPanel() {
    chunk.reads += 1;
    if (chunk.failures > 0) {
      chunk.failures -= 1;
      throw new Error('Failed to fetch dynamically imported module');
    }
    return () => <p>the REPL</p>;
  },
}));

/** The panel keeps what it loaded for the page's life, so each test starts from fresh modules. */
async function load() {
  vi.resetModules();
  const { render } = await import('solid-js/web');
  const { LazyReplPanel } = await import('./LazyReplPanel');
  return (el: HTMLElement, device: TTBoardDevice) =>
    render(() => <LazyReplPanel device={device} />, el);
}

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('LazyReplPanel', () => {
  const device = {} as TTBoardDevice;
  let el: HTMLElement;
  let dispose: () => void;
  let mount: Awaited<ReturnType<typeof load>>;

  beforeEach(() => {
    chunk.failures = 0;
    chunk.reads = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    el = document.createElement('div');
    document.body.appendChild(el);
  });
  afterEach(() => {
    dispose();
    el.remove();
    vi.restoreAllMocks();
  });

  test('says it is loading, then shows the panel', async () => {
    mount = await load();
    dispose = mount(el, device);
    expect(el.textContent).toMatch(/Loading the REPL/);
    await settle();
    expect(el.textContent).toBe('the REPL');
  });

  test('a chunk that does not load says so, and Try again loads it', async () => {
    chunk.failures = 1;
    mount = await load();
    dispose = mount(el, device);
    await settle();
    expect(el.textContent).toMatch(/could not be loaded.*Failed to fetch.*reload the page/);
    const retry = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Try again');
    expect(retry).toBeDefined();

    retry!.click();
    await settle();

    expect(el.textContent).toBe('the REPL');
  });

  test('closing and reopening the tab neither loads the chunk again nor repeats a failure', async () => {
    chunk.failures = 1;
    mount = await load();
    dispose = mount(el, device);
    await settle();
    [...el.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!.click();
    await settle();
    expect(el.textContent).toBe('the REPL');
    const reads = chunk.reads;

    dispose();
    dispose = mount(el, device);
    await settle();

    expect(el.textContent).toBe('the REPL');
    expect(chunk.reads).toBe(reads);
  });

  describe('the address of a retry', () => {
    afterEach(() => vi.unstubAllGlobals());

    test('is the same file under ?retry=N, next to the entry, when the build names the chunk', async () => {
      vi.stubGlobal('__REPL_CHUNK__', 'tt-commander-embed-ReplPanel.js');
      const { replChunkAddress } = await import('./LazyReplPanel');
      const entry = 'https://tinytapeout.example/static/tt-commander/1.2.3/tt-commander-embed.js';
      expect(replChunkAddress(0, entry)).toBeNull();
      expect(replChunkAddress(1, entry)).toBe(
        'https://tinytapeout.example/static/tt-commander/1.2.3/tt-commander-embed-ReplPanel.js?retry=1',
      );
      expect(replChunkAddress(2, entry)).toMatch(/\?retry=2$/);
    });

    test('is not used by a build that does not name the chunk', async () => {
      const { replChunkAddress } = await import('./LazyReplPanel');
      expect(replChunkAddress(1, 'https://h/a/tt-commander-embed.js')).toBeNull();
    });

    test('is what Try again asks for', async () => {
      vi.stubGlobal('__REPL_CHUNK__', 'tt-commander-embed-ReplPanel.js');
      chunk.failures = 1;
      mount = await load();
      dispose = mount(el, device);
      await settle();
      [...el.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!.click();
      // Under test the address is no module that exists, so the failure names it. How
      // long the loader takes to fail depends on the machine: wait for it.
      for (let i = 0; i < 200 && /Loading the REPL/.test(el.textContent ?? ''); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(el.textContent).toMatch(/tt-commander-embed-ReplPanel\.js\?retry=1/);
    });
  });
});
