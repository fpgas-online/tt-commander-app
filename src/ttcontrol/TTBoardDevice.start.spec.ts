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
 *  block       on an empty `...` line inside `while True:`: Ctrl-A, Ctrl-B and an empty
 *              line all RUN the block (as MicroPython 1.24 does)
 *  locked      the block is running, prints the version for ever and reads no input;
 *              Ctrl-C reaches it only while its small input buffer is not yet full
 */
type ReplState = 'friendly' | 'raw' | 'running' | 'half-typed' | 'block' | 'locked';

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
  /** Bytes the board received while locked. */
  lockedBytes = 0;
  /** A board whose raw REPL never says so (the banner is never printed). */
  refuseRaw = false;
  /** How long the SDK needs to start after a soft reset. It reads no input in that time. */
  bootMs = 0;
  /** Ctrl-C ended the SDK's main.py while it started: there is no `tt` until the next power cycle. */
  sdkKilled = false;
  private bootedAt = 0;
  private waiting = '';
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
    if (mode === 'locked') this.lock();
  }

  /** Milliseconds since the board was made. */
  now() {
    return Date.now() - this.t0;
  }

  say(text: string, afterMs = 0) {
    setTimeout(() => {
      // The viewer may have cancelled its reader (closed) by then.
      try {
        this.controller.enqueue(new TextEncoder().encode(text));
      } catch {
        /* closed */
      }
    }, afterMs);
  }

  private answer() {
    if (this.answerAfterMs !== null) this.say('tt.sdk_version=2.0.4\r\n', this.answerAfterMs);
  }

  private lock() {
    this.mode = 'locked';
    setInterval(() => {
      if (this.state === 'open') this.say('tt.sdk_version=2.0.4\r\n');
    }, 100);
  }

  private runLine() {
    if (this.buffer.includes(QUESTION)) this.answer();
    else if (this.buffer && this.mode !== 'raw') this.junkRun += 1;
    this.buffer = '';
  }

  private receive(text: string) {
    this.writes.push({ at: this.now(), text });
    this.take(text);
  }

  private take(text: string) {
    for (const c of text) {
      if (this.now() < this.bootedAt) {
        if (c !== '\x03') {
          this.waiting += c;
          continue;
        }
        this.sdkKilled = true;
        this.bootedAt = 0;
        this.waiting = '';
        continue;
      }
      if (this.mode === 'running') {
        if (c === '\x03') this.mode = 'friendly';
        continue;
      }
      if (this.mode === 'locked') {
        this.lockedBytes += 1;
        if (c === '\x03' && this.lockedBytes <= 64) {
          this.mode = 'friendly';
          this.buffer = '';
        }
        continue;
      }
      if (this.mode === 'block') {
        // An empty `...` line: Ctrl-A, Ctrl-B and Enter all run the block.
        if (c === '\x03') {
          this.mode = 'friendly';
          this.buffer = '';
        } else if (c === '\x01' || c === '\x02' || ((c === '\n' || c === '\r') && !this.buffer)) {
          this.lock();
        } else if (c === '\n' || c === '\r') this.buffer = '';
        else this.buffer += c;
        continue;
      }
      switch (c) {
        case '\x01':
          this.mode = 'raw';
          this.buffer = '';
          if (!this.refuseRaw) this.say('raw REPL; CTRL-B to exit\r\n>');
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
            this.bootedAt = this.now() + this.bootMs;
            setTimeout(() => {
              const waiting = this.waiting;
              this.waiting = '';
              this.take(waiting);
            }, this.bootMs);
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
  /** The ttcontrol.py script write: the only long write that ends in Ctrl-D. */
  get scripts() {
    return this.writes.filter((w) => w.text.endsWith('\x04') && w.text.length > 100);
  }
  get wentOnAt() {
    return this.writes.find((w) => w.text.startsWith('\x01'))?.at;
  }
}

async function connect(
  mode: ReplState,
  answerAfterMs: number | null,
  runForMs = 8000,
  refuseRaw = false,
) {
  const board = new SimBoard(mode, answerAfterMs);
  board.refuseRaw = refuseRaw;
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

describe('start(): the script is sent only to a board that said it is in the raw REPL', () => {
  test('on an empty `...` line the question runs the block: the script is not sent into it', async () => {
    const { board, device } = await connect('block', 0);
    // Ctrl-B on the empty line ran the block, and the board printed the version for ever.
    expect(device.data.version).toBe('2.0.4');
    expect(board.lockedBytes).toBeLessThan(64);
    // The script went only after Ctrl-C had freed the board and it had entered the raw REPL.
    expect(board.scripts).toHaveLength(1);
    expect(board.scripts[0].at).toBeGreaterThanOrEqual(1000);
    expect(board.resets).toEqual([]);
  });

  test('a board that is already locked is freed with Ctrl-C before the script', async () => {
    const { board } = await connect('locked', 0);
    expect(board.lockedBytes).toBeLessThan(64);
    expect(board.scripts).toHaveLength(1);
  });

  test.each<ReplState>(['friendly', 'raw'])(
    'a board in state %s gets Ctrl-A alone and the script after its banner',
    async (mode) => {
      const { board } = await connect(mode, 300);
      const ctrlA = board.writes.find((w) => w.text === '\x01');
      expect(ctrlA).toBeDefined();
      expect(board.scripts).toHaveLength(1);
      expect(board.scripts[0].at).toBeGreaterThanOrEqual(ctrlA!.at);
    },
  );

  test('a board that never says it is in the raw REPL gets no script: one reset, one more try, then it is unreachable', async () => {
    const { board, device } = await connect('friendly', 0, 20000, true);
    expect(board.scripts).toEqual([]);
    expect(board.loneCtrlD).toHaveLength(1);
    expect(device.data.unreachable).toBe(true);
  });

  test('a board that takes the raw REPL only after the reset gets the script after the reset', async () => {
    const board = new SimBoard('friendly', 0);
    board.refuseRaw = true;
    // The reset brings it back right.
    const reset = board.say.bind(board);
    board.say = (text, afterMs) => {
      if (text.startsWith('MPY: soft reboot')) board.refuseRaw = false;
      reset(text, afterMs);
    };
    const device = new TTBoardDevice(board);
    const started = device.start();
    await vi.advanceTimersByTimeAsync(20000);
    await started;
    expect(board.loneCtrlD).toHaveLength(1);
    expect(board.scripts).toHaveLength(1);
    expect(board.scripts[0].at).toBeGreaterThan(board.loneCtrlD[0].at);
    expect(device.data.unreachable).toBe(false);
  });

  test.each([3000, 5200, 8000])(
    'a board that needs %i ms to start after the reset is not interrupted in its start',
    async (bootMs) => {
      const board = new SimBoard('friendly', null);
      board.bootMs = bootMs;
      const started = new TTBoardDevice(board).start();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(20000);
      await started;
      expect(board.resets).toHaveLength(1);
      expect(board.sdkKilled).toBe(false);
      expect(board.scripts).toHaveLength(1);
      expect(board.scripts[0].at).toBeGreaterThanOrEqual(board.resets[0] + bootMs);
    },
  );

  test('closing while it waits for the banner sends neither the script nor the reset', async () => {
    const board = new SimBoard('friendly', 0);
    board.refuseRaw = true;
    const device = new TTBoardDevice(board);
    const started = device.start();
    await vi.advanceTimersByTimeAsync(500);
    await device.close();
    await vi.advanceTimersByTimeAsync(20000);
    await started;
    expect(board.scripts).toEqual([]);
    expect(board.loneCtrlD).toEqual([]);
    // Only the leaving viewer's own Ctrl-C Ctrl-C Ctrl-B, at the moment it left.
    expect(board.ctrlC.map((w) => [w.at, w.text])).toEqual([[500, '\x03\x03\x02']]);
  });
});

describe('start(): close()', () => {
  test('during the questions: wakes the wait at once, and sends no script and no reset', async () => {
    const board = new SimBoard('friendly', null);
    const device = new TTBoardDevice(board);
    let done = false;
    const started = device.start().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(300);
    expect(done).toBe(false);
    await device.close();
    // Settled by the close, not by the 1 s the wait had left.
    await vi.advanceTimersByTimeAsync(0);
    await started;
    expect(done).toBe(true);
    await vi.advanceTimersByTimeAsync(20000);
    expect(board.scripts).toEqual([]);
    expect(board.loneCtrlD).toEqual([]);
    expect(board.writes.filter((w) => w.text.includes(QUESTION))).toHaveLength(1);
  });

  test('during the boot wait: stops asking', async () => {
    const board = new SimBoard('friendly', null);
    board.say('BOOT: Tiny Tapeout SDK\r\n', 100);
    const device = new TTBoardDevice(board);
    const started = device.start();
    await vi.advanceTimersByTimeAsync(2500);
    await device.close();
    const asked = board.writes.filter((w) => w.text.includes(QUESTION)).length;
    await vi.advanceTimersByTimeAsync(20000);
    await started;
    expect(board.writes.filter((w) => w.text.includes(QUESTION))).toHaveLength(asked);
    expect(board.loneCtrlD).toEqual([]);
    expect(board.scripts).toEqual([]);
  });

  test('before the banner came: the script is not sent by the late banner', async () => {
    const board = new SimBoard('friendly', 0);
    const device = new TTBoardDevice(board);
    const started = device.start();
    await vi.advanceTimersByTimeAsync(0);
    await device.close();
    await vi.advanceTimersByTimeAsync(10000);
    await started;
    expect(board.scripts).toEqual([]);
  });
});

describe('start(): a board that was sent Ctrl-C is not left to boot', () => {
  test('a boot line after Ctrl-C does not start the 6 s wait: the reset follows the tries', async () => {
    const board = new SimBoard('friendly', null);
    // Its boot line comes after Ctrl-C was sent at 2 s.
    board.say('BOOT: Tiny Tapeout SDK\r\n', 2500);
    const device = new TTBoardDevice(board);
    const started = device.start();
    await vi.advanceTimersByTimeAsync(12000);
    await started;
    expect(board.ctrlC[0].at).toBe(2000);
    expect(board.loneCtrlD.map((w) => w.at)).toEqual([2500]);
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
