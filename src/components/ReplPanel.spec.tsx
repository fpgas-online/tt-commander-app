// @vitest-environment jsdom
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026, fpgas.online contributors

import { render } from 'solid-js/web';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { TTBoardDevice } from '~/ttcontrol/TTBoardDevice';
import { ReplPanel } from './ReplPanel';

// xterm needs a canvas, which jsdom does not have; what matters here is what
// the panel does with the terminal, so every terminal is recorded.
const { terminals, FakeTerminal } = vi.hoisted(() => {
  const terminals: {
    open: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  }[] = [];
  class FakeTerminal {
    disposed = false;
    open = vi.fn(() => {
      if (this.disposed) throw new Error('open() on a disposed terminal');
    });
    dispose = vi.fn(() => {
      this.disposed = true;
    });
    write = vi.fn();
    focus = vi.fn();
    loadAddon() {}
    onData() {}
    constructor() {
      terminals.push(this);
    }
  }
  return { terminals, FakeTerminal };
});
vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

function fakeDevice() {
  const device = {
    attachTerminal: vi.fn<(listener: (data: string) => void) => Promise<void>>(async () => {}),
    detachTerminal: vi.fn(async () => {}),
    terminalWrite: vi.fn(async () => {}),
  };
  return device as typeof device & TTBoardDevice;
}

describe('ReplPanel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    terminals.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('disposes its terminal and hands the board back when it is unmounted', () => {
    const device = fakeDevice();
    const el = document.createElement('div');
    const dispose = render(() => <ReplPanel device={device} />, el);
    vi.runAllTimers();
    expect(terminals).toHaveLength(1);
    expect(terminals[0].open).toHaveBeenCalledTimes(1);

    dispose();

    expect(terminals[0].dispose).toHaveBeenCalledTimes(1);
    expect(device.detachTerminal).toHaveBeenCalledTimes(1);
  });

  test('does not open a terminal that was disposed before it could open', () => {
    const device = fakeDevice();
    const el = document.createElement('div');
    const dispose = render(() => <ReplPanel device={device} />, el);

    dispose();
    vi.runAllTimers();

    expect(terminals[0].open).not.toHaveBeenCalled();
  });

  test('a new mount gets a working terminal of its own, fed by the device', () => {
    const device = fakeDevice();
    for (let i = 0; i < 2; i++) {
      const el = document.createElement('div');
      const dispose = render(() => <ReplPanel device={device} />, el);
      vi.runAllTimers();
      const listener = device.attachTerminal.mock.calls[i][0];
      listener('hello');
      expect(terminals[i].write).toHaveBeenCalledWith('hello');
      expect(terminals[i].open).toHaveBeenCalledTimes(1);
      expect(el.textContent).toMatch(/REPL tip/);
      dispose();
    }
    expect(terminals.map((t) => t.dispose.mock.calls.length)).toEqual([1, 1]);
  });

  describe('focus', () => {
    /** The widget's root with its REPL tab button, on a host page with a field of its own. */
    function page() {
      const host = document.createElement('div');
      host.innerHTML =
        '<input id="field"><section id="root"><button id="tab">REPL</button><div id="mount"></div></section>';
      document.body.appendChild(host);
      return {
        mount: host.querySelector<HTMLElement>('#mount')!,
        field: host.querySelector<HTMLElement>('#field')!,
        tab: host.querySelector<HTMLElement>('#tab')!,
        remove: () => host.remove(),
      };
    }

    test('goes to the terminal when the focus is still on the tab that was clicked', () => {
      const p = page();
      p.tab.focus();
      const dispose = render(() => <ReplPanel device={fakeDevice()} />, p.mount);
      vi.runAllTimers();
      expect(terminals[0].focus).toHaveBeenCalledTimes(1);
      dispose();
      p.remove();
    });

    test('goes to the terminal when nothing has the focus', () => {
      const p = page();
      (document.activeElement as HTMLElement | null)?.blur();
      const dispose = render(() => <ReplPanel device={fakeDevice()} />, p.mount);
      vi.runAllTimers();
      expect(terminals[0].focus).toHaveBeenCalledTimes(1);
      dispose();
      p.remove();
    });

    test('stays with a field the visitor moved to while the panel was arriving', () => {
      const p = page();
      p.tab.focus();
      const dispose = render(() => <ReplPanel device={fakeDevice()} />, p.mount);
      p.field.focus();
      vi.runAllTimers();
      expect(document.activeElement).toBe(p.field);
      expect(terminals[0].focus).not.toHaveBeenCalled();
      dispose();
      p.remove();
    });
  });
});
