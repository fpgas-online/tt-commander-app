// @vitest-environment node
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026, fpgas.online contributors

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { deviceState, updateDeviceState } from '~/model/DeviceState';
import type { SerialTransport, TransportState } from '~/transport/SerialTransport';
import { TTBoardDevice } from './TTBoardDevice';

/**
 * One board and the Pi's bridge in front of it: every byte any viewer writes
 * reaches the board, every byte the board prints reaches every viewer. The board
 * models the REPL as pyexec.c does: Ctrl-A in either mode prints the raw REPL
 * banner and starts an empty buffer, Ctrl-B leaves the raw REPL, Ctrl-C clears
 * the buffer, and Ctrl-D runs the buffer in the raw REPL but is a soft reset at
 * the friendly prompt.
 */
class SharedBoard {
  mode: 'friendly' | 'raw' = 'friendly';
  private buffer = '';
  resets = 0;
  /** What ran in the raw REPL, and what ran as a line at the prompt. */
  executed: string[] = [];
  lines: string[] = [];
  private viewers = new Set<Viewer>();

  attach() {
    const viewer = new Viewer(this);
    this.viewers.add(viewer);
    return viewer;
  }

  detach(viewer: Viewer) {
    this.viewers.delete(viewer);
  }

  broadcast(text: string) {
    for (const v of this.viewers) v.hear(text);
  }

  receive(text: string) {
    for (const c of text) {
      switch (c) {
        case '\x01':
          this.broadcast(
            this.mode === 'friendly'
              ? '\r\nraw REPL; CTRL-B to exit\r\n>'
              : 'raw REPL; CTRL-B to exit\r\n>',
          );
          this.mode = 'raw';
          this.buffer = '';
          break;
        case '\x02':
          if (this.mode === 'raw') this.broadcast('\r\n');
          this.mode = 'friendly';
          this.buffer = '';
          break;
        case '\x03':
          this.buffer = '';
          break;
        case '\x04':
          if (this.mode === 'raw') {
            const code = this.buffer;
            this.buffer = '';
            this.executed.push(code);
            this.broadcast('OK');
            if (code.includes('dump_state()')) this.broadcast('tt.mode=ASIC_RP_CONTROL\r\n');
            if (code.includes('tt.sdk_version')) this.broadcast('tt.sdk_version=2.0.4\r\n');
            this.broadcast('\x04\x04>');
          } else {
            this.resets += 1;
            this.buffer = '';
            this.broadcast('\r\nMPY: soft reboot\r\nBOOT: Tiny Tapeout SDK\r\n');
          }
          break;
        case '\r':
        case '\n':
          if (this.mode === 'raw') {
            this.buffer += c;
          } else if (this.buffer) {
            this.lines.push(this.buffer);
            if (this.buffer.includes('tt.sdk_version')) this.broadcast('tt.sdk_version=2.0.4\r\n');
            this.buffer = '';
          }
          break;
        default:
          this.buffer += c;
      }
    }
  }
}

class Viewer extends EventTarget implements SerialTransport {
  state: TransportState = 'open';
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly readable = new ReadableStream<Uint8Array>({
    start: (c) => {
      this.controller = c;
    },
  });
  readonly writable: WritableStream<Uint8Array>;

  constructor(private board: SharedBoard) {
    super();
    this.writable = new WritableStream<Uint8Array>({
      write: (chunk) => board.receive(new TextDecoder().decode(chunk)),
    });
  }

  hear(text: string) {
    try {
      this.controller.enqueue(new TextEncoder().encode(text));
    } catch {
      // A viewer that has stopped reading hears nothing more.
    }
  }

  async close() {
    this.state = 'closed';
    this.board.detach(this);
  }
}

async function settle(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

/** A viewer that has connected and is set up. */
async function join(board: SharedBoard) {
  const device = new TTBoardDevice(board.attach());
  const started = device.start();
  await settle(1500);
  await started;
  return device;
}

async function leave(device: TTBoardDevice) {
  const closing = device.close();
  await settle(10000);
  await closing;
}

beforeEach(() => {
  vi.useFakeTimers();
  // close() reports each teardown step that the carrier no longer takes.
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  updateDeviceState({ uiInEnabled: false });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('two viewers on one board', () => {
  test('a viewer who leaves does not make the other one’s next command a soft reset', async () => {
    const board = new SharedBoard();
    const a = await join(board);
    const b = await join(board);
    await leave(b);
    expect(board.mode).toBe('friendly');

    await a.resetProject();
    await settle(50);

    expect(board.resets).toBe(0);
    expect(board.executed).toContain('reset_project()');
    await leave(a);
  });

  test.each(['\x02', '\r\x02'])(
    'the script is not typed at the prompt when another viewer’s %j arrives after the banner',
    async (other) => {
      const board = new SharedBoard();
      const receive = board.receive.bind(board);
      let asked = false;
      // Between this viewer's Ctrl-A and its script, the other one leaves the raw REPL.
      board.receive = (text: string) => {
        receive(text);
        if (!asked && text === '\x01') {
          asked = true;
          receive(other);
        }
      };
      const a = await join(board);
      expect(asked).toBe(true);
      expect(board.executed.some((code) => code.includes('def dump_state():'))).toBe(true);
      expect(board.lines.some((line) => line.includes('def dump_state():'))).toBe(false);
      expect(board.resets).toBe(0);
      await leave(a);
    },
  );

  test('a command is not a soft reset whatever mode the board is in', async () => {
    const board = new SharedBoard();
    const a = await join(board);
    for (const mode of ['friendly', 'raw'] as const) {
      board.mode = mode;
      await a.manualClock();
      await settle(50);
    }
    expect(board.resets).toBe(0);
    expect(board.executed.filter((c) => c === 'manual_clock()')).toHaveLength(2);
    await leave(a);
  });

  test('a viewer who joins and leaves leaves the other one’s REPL tab at the prompt, with no reset', async () => {
    const board = new SharedBoard();
    const a = await join(board);
    const heard: string[] = [];
    await a.attachTerminal((data) => heard.push(data));
    await settle(50);
    expect(board.mode).toBe('friendly');

    const b = await join(board);
    await leave(b);

    expect(board.resets).toBe(0);
    expect(board.mode).toBe('friendly');
    // What A types now runs as a line at the prompt.
    await a.terminalWrite('print(1)\r\n');
    await settle(50);
    expect(board.lines).toContain('print(1)');
    expect(board.resets).toBe(0);
  });

  test('every command still updates the page, and the banner does not fill the log', async () => {
    const board = new SharedBoard();
    const a = await join(board);
    const before = a.data.logs.length;
    for (let i = 0; i < 5; i++) {
      await a.syncState();
      await settle(20);
    }
    expect(deviceState.uiInEnabled).toBe(true);
    const texts = a.data.logs.slice(before).map((l) => l.text);
    expect(texts.filter((t) => /raw REPL/.test(t))).toEqual([]);
    expect(texts.filter((t) => t === 'dump_state()')).toHaveLength(5);
    await leave(a);
  });
});
