// @vitest-environment node
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026, fpgas.online contributors

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SerialTransport, TransportState } from '~/transport/SerialTransport';
import { TTBoardDevice } from './TTBoardDevice';
import ttControl from './ttcontrol.py?raw';

/**
 * What the board's REPL is doing when a viewer connects:
 *  friendly    at the `>>> ` prompt
 *  raw         in the raw REPL, left there by somebody's broken connection
 *  running     in the middle of a program that does not read its input
 *  half-typed  at the prompt with a half-typed line that Enter would run
 */
type ReplState = 'friendly' | 'raw' | 'running' | 'half-typed';

const QUESTION = 'tt.sdk_version={tt.version}';

/**
 * A board behind a slow carrier. It models the MicroPython REPL control
 * characters: Ctrl-A friendly->raw, Ctrl-B raw->friendly, Ctrl-C ends a running
 * program or a half-typed line, Ctrl-D resets at the prompt and runs the
 * buffer in the raw REPL. The answer to the question reaches the viewer
 * `answerAfterMs` after the board ran it (null: never).
 */
class SimBoard extends EventTarget implements SerialTransport {
  state: TransportState = 'open';
  readonly writes: { at: number; text: string }[] = [];
  resets: number[] = [];
  junkRun = 0;
  private mode: ReplState;
  private buffer = '';
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly readable = new ReadableStream<Uint8Array>({
    start: (c) => {
      this.controller = c;
    },
  });
  readonly writable = new WritableStream<Uint8Array>({
    write: (chunk) => this.receive(new TextDecoder().decode(chunk)),
  });
  private t0 = Date.now();

  constructor(
    mode: ReplState,
    private answerAfterMs: number | null,
  ) {
    super();
    this.mode = mode;
    if (mode === 'half-typed') this.buffer = 'machine.res';
  }

  /** Milliseconds since the board was made. */
  now() {
    return Date.now() - this.t0;
  }

  say(text: string, afterMs = 0) {
    setTimeout(() => this.controller.enqueue(new TextEncoder().encode(text)), afterMs);
  }

  private answer() {
    if (this.answerAfterMs !== null) this.say('tt.sdk_version=2.0.4\r\n', this.answerAfterMs);
  }

  private runLine() {
    if (this.buffer.includes(QUESTION)) this.answer();
    else if (this.buffer && this.mode !== 'raw') this.junkRun += 1;
    this.buffer = '';
  }

  private receive(text: string) {
    this.writes.push({ at: this.now(), text });
    for (const c of text) {
      if (this.mode === 'running') {
        if (c === '\x03') this.mode = 'friendly';
        continue;
      }
      switch (c) {
        case '\x01':
          this.mode = 'raw';
          this.buffer = '';
          break;
        case '\x02':
          // Raw REPL: leaves it and drops its buffer. At the prompt: the cursor moves.
          if (this.mode === 'raw') {
            this.mode = 'friendly';
            this.buffer = '';
          }
          break;
        case '\x03':
          this.buffer = '';
          if (this.mode === 'half-typed') this.mode = 'friendly';
          break;
        case '\x04':
          if (this.mode === 'raw') {
            this.runLine();
          } else {
            this.resets.push(this.now());
            this.mode = 'friendly';
            this.buffer = '';
            this.say('MPY: soft reboot\r\nBOOT: Tiny Tapeout SDK\r\n');
          }
          break;
        case '\n':
        case '\r':
          if (this.mode === 'raw') this.buffer += c;
          else {
            this.runLine();
            if (this.mode === 'half-typed') this.mode = 'friendly';
          }
          break;
        default:
          this.buffer += c;
      }
    }
  }

  async close() {
    this.state = 'closed';
  }

  /** A write that is only Ctrl-D: at a prompt, the soft reset. */
  get loneCtrlD() {
    return this.writes.filter((w) => w.text === '\x04');
  }
  get ctrlC() {
    return this.writes.filter((w) => w.text.includes('\x03'));
  }
  get ctrlB() {
    return this.writes.filter((w) => w.text.includes('\x02'));
  }
  /** When the viewer went on to enter the raw REPL for its own script. */
  get wentOnAt() {
    return this.writes.find((w) => w.text.startsWith('\x01'))?.at;
  }
}

async function connect(mode: ReplState, answerAfterMs: number | null, runForMs = 8000) {
  const board = new SimBoard(mode, answerAfterMs);
  const device = new TTBoardDevice(board);
  const started = device.start();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(runForMs);
  await started;
  return { board, device };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('start(): a board that answers at the prompt', () => {
  test.each([0, 80, 300, 1500])(
    'answering after %i ms is never reset, and the viewer goes on as soon as it answers',
    async (ms) => {
      const { board, device } = await connect('friendly', ms);
      expect(board.resets).toEqual([]);
      expect(board.loneCtrlD).toEqual([]);
      expect(board.ctrlC).toEqual([]);
      expect(device.data.version).toBe('2.0.4');
      expect(board.wentOnAt).toBe(ms);
    },
  );

  test('a board on a USB cable that answers at once is not made to wait', async () => {
    // Upstream waits a fixed 100 ms after asking.
    const { board } = await connect('friendly', 0);
    expect(board.wentOnAt).toBe(0);
  });

  test('asks again at 1 s, with Ctrl-B again, when the first try was not answered', async () => {
    const { board } = await connect('friendly', 1500);
    expect(board.writes.filter((w) => w.text.includes(QUESTION)).map((w) => w.at)).toEqual([
      0, 1000,
    ]);
  });
});

describe('start(): a board that is not at the prompt', () => {
  test('in a raw REPL left behind: the first try (Ctrl-B and the question) gets the answer, with no reset', async () => {
    const { board, device } = await connect('raw', 300);
    expect(board.resets).toEqual([]);
    expect(board.loneCtrlD).toEqual([]);
    expect(board.ctrlC).toEqual([]);
    expect(board.ctrlB.map((w) => w.at)).toEqual([0]);
    expect(device.data.version).toBe('2.0.4');
    expect(board.wentOnAt).toBe(300);
  });

  test('in a running program: Ctrl-C only after 2 s of silence, and no reset', async () => {
    const { board, device } = await connect('running', 300);
    expect(board.resets).toEqual([]);
    expect(board.loneCtrlD).toEqual([]);
    expect(board.ctrlC.map((w) => w.at)).toEqual([2000]);
    expect(device.data.version).toBe('2.0.4');
    expect(board.wentOnAt).toBe(2300);
  });

  test('with a half-typed line: answers at once; the line is run once, as today', async () => {
    const { board, device } = await connect('half-typed', 300);
    expect(board.resets).toEqual([]);
    expect(board.loneCtrlD).toEqual([]);
    expect(board.ctrlC).toEqual([]);
    expect(board.junkRun).toBe(1);
    expect(device.data.version).toBe('2.0.4');
  });
});

describe('start(): a board that stays silent', () => {
  test.each<ReplState>(['friendly', 'raw', 'running', 'half-typed'])(
    'in state %s is reset only after 3 s, once, after the gentler tries',
    async (mode) => {
      const { board } = await connect(mode, null);
      expect(board.loneCtrlD.map((w) => w.at)).toEqual([3000]);
      expect(board.resets.length).toBeLessThanOrEqual(1);
      // The gentler tries came first: Ctrl-B at 0 and 1 s, Ctrl-C at 2 s.
      expect(board.ctrlB.slice(0, 2).map((w) => w.at)).toEqual([0, 1000]);
      expect(board.ctrlC[0].at).toBe(2000);
    },
  );
});

describe('start(): a board that is booting', () => {
  test('is not interrupted or reset while it boots, and answers when it is up', async () => {
    const board = new SimBoard('friendly', 0);
    // It prints its boot line at 0.5 s and takes 4 s to come up.
    board.say('BOOT: Tiny Tapeout SDK\r\n', 500);
    const device = new TTBoardDevice(board);
    // Not up yet: the question is lost until it is.
    const lateBoard = board as unknown as { answerAfterMs: number | null };
    lateBoard.answerAfterMs = null;
    setTimeout(() => (lateBoard.answerAfterMs = 0), 4000);
    const started = device.start();
    await vi.advanceTimersByTimeAsync(8000);
    await started;
    expect(board.resets).toEqual([]);
    expect(board.ctrlC).toEqual([]);
    expect(board.ctrlB.map((w) => w.at)).toEqual([0]);
    expect(device.data.version).toBe('2.0.4');
    // Asked again once a second from the boot line on; the ask at 4.5 s was the first it could answer.
    expect(board.writes.filter((w) => w.text.includes(QUESTION)).map((w) => w.at)).toEqual([
      0, 500, 1500, 2500, 3500, 4500,
    ]);
    expect(board.wentOnAt).toBeGreaterThanOrEqual(4500);
    expect(board.wentOnAt).toBeLessThanOrEqual(4501);
  });

  test('that never comes up is reset 6 s after its boot line', async () => {
    const board = new SimBoard('friendly', null);
    board.say('BOOT: Tiny Tapeout SDK\r\n', 500);
    const device = new TTBoardDevice(board);
    const started = device.start();
    await vi.advanceTimersByTimeAsync(10000);
    await started;
    expect(board.loneCtrlD.map((w) => w.at)).toEqual([6500]);
  });
});

describe('ttcontrol.py, loaded onto a board that already runs it', () => {
  test('keeps the monitors an earlier load started', () => {
    // A second `_tt_timers = dict()` would orphan the earlier viewer's timers: their
    // next tick finds no entry and stops them.
    expect(ttControl).toMatch(/try:\n\s+_tt_timers\nexcept NameError:\n\s+_tt_timers = dict\(\)/);
    expect(ttControl.match(/^_tt_timers = dict\(\)/gm)).toBeNull();
  });
});
