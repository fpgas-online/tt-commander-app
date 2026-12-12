// @vitest-environment jsdom
// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026, fpgas.online contributors

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mountCommander } from '~/embed';
import { FakeWebSocket } from '~/transport/testing/FakeWebSocket';
import { TTBoardDevice } from '~/ttcontrol/TTBoardDevice';

// jsdom has no canvas and xterm asks for a 2d context — at import time, and
// again while rendering — which jsdom reports on its virtual console, out of
// reach of a console spy. vi.hoisted() runs before the imports below, which is
// the only point early enough to head the first one off.
vi.hoisted(() => {
  const context = {
    fillStyle: '',
    fillRect: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  };
  HTMLCanvasElement.prototype.getContext = (() =>
    context) as unknown as HTMLCanvasElement['getContext'];
});

/**
 * Expected noise, not a signal: the widget logs a warning whenever a carrier
 * dies mid-bootstrap, and a debug line for each teardown step the carrier no
 * longer takes; several tests kill one deliberately. Silencing it
 * keeps a green run's output empty, so real output stands out.
 */
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

/** Let queued promise jobs run while fake timers are installed. */
async function flush(times = 8) {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

describe('mountCommander', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('mounts into the element, shows connecting state, and unmounts cleanly', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    // A URL nothing listens on: we only assert the initial render + teardown.
    const handle = mountCommander(el, {
      transport: { kind: 'websocket', url: 'ws://127.0.0.1:9/serial' },
      board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
    });
    expect(el.textContent).toMatch(/connecting/i);
    handle.unmount();
    expect(el.childElementCount).toBe(0);
    el.remove();
  });

  /** CSS rules injected into the document that would restyle the host page. */
  function globalRulesTargetingHost() {
    return [...document.querySelectorAll('style')]
      .flatMap((s) => (s.textContent ?? '').split('}'))
      .filter((rule) => /(^|,|\s)(html|body)\s*\{/.test(rule + '{'));
  }

  test('does not inject global styles for the host page', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    document.body.style.margin = '17px';
    const handle = mountCommander(el, {
      transport: { kind: 'websocket', url: 'ws://127.0.0.1:9/serial' },
      board: { slug: 'tt06', kind: 'asic' },
    });
    expect(globalRulesTargetingHost()).toEqual([]);
    expect(document.body.style.margin).toBe('17px');
    handle.unmount();
    document.body.style.margin = '';
    el.remove();
  });

  test('shows the close code and reconnects after the back-off', async () => {
    // Pin the jitter so the retry lands on exactly the nominal delay.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    FakeWebSocket.last.serverOpen();
    // The board answers; the Commander is not shown before it has.
    FakeWebSocket.last.serverBinary(
      Uint8Array.from('tt.sdk_version=2.0.4\r\n', (c) => c.charCodeAt(0)),
    );
    await vi.advanceTimersByTimeAsync(10);
    // And, asked to enter the raw REPL, says so.
    FakeWebSocket.last.serverBinary(
      Uint8Array.from('raw REPL; CTRL-B to exit\r\n>', (c) => c.charCodeAt(0)),
    );
    await vi.advanceTimersByTimeAsync(50);
    // The Commander is up: its shuttle line replaced the "connecting" banner.
    expect(el.textContent).toMatch(/Shuttle:/);
    expect(el.textContent).not.toMatch(/connecting/i);

    FakeWebSocket.last.serverClose(1011, 'board disconnected');
    await flush();
    expect(el.textContent).toMatch(/1011 board disconnected/);

    // Nothing yet just before the first back-off delay elapses…
    await vi.advanceTimersByTimeAsync(900);
    expect(FakeWebSocket.instances).toHaveLength(1);
    // …and a fresh socket once it does.
    await vi.advanceTimersByTimeAsync(200);
    expect(FakeWebSocket.instances).toHaveLength(2);

    handle.unmount();
    el.remove();
  });
});

describe('mountCommander().refreshDesigns', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('is a function', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
    });
    expect(typeof handle.refreshDesigns).toBe('function');
    handle.unmount();
    el.remove();
  });

  test('resolves without fetching for an asic board', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
    });

    await expect(handle.refreshDesigns()).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    handle.unmount();
    el.remove();
  });

  test('fetches the daemon design list for an fpga board with an apiBase', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ enabled: null, designs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'fpga-1', kind: 'fpga' },
      apiBase: '/api/board/fpga-1',
    });

    await handle.refreshDesigns();
    expect(fetchMock).toHaveBeenCalledWith('/api/board/fpga-1/designs', expect.anything());

    handle.unmount();
    el.remove();
  });
});

describe('mountCommander carrier teardown (#7)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('closes the carrier synchronously when the device reports close, before dev.close() finishes tearing down', async () => {
    // Simulate TTBoardDevice.run()'s reader-error path: it dispatches its own
    // 'close' event on itself (independent of the carrier's socket closing),
    // which used to rely on dev.close()'s multi-await teardown chain to ever
    // reach transport.close() — and that chain can stall (e.g. awaiting a
    // REPL response that will never arrive once the reader is dead).
    const startSpy = vi.spyOn(TTBoardDevice.prototype, 'start').mockResolvedValue(undefined);

    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
    });

    FakeWebSocket.last.serverOpen();
    await flush();
    expect(startSpy.mock.instances).toHaveLength(1);
    const dev = startSpy.mock.instances[0] as unknown as TTBoardDevice;

    const socket = FakeWebSocket.last;
    const closeSpy = vi.spyOn(socket, 'close');

    dev.dispatchEvent(new Event('close'));

    // No await here: the carrier must be closed synchronously within the
    // 'close' handler, not only after dev.close()'s async teardown chain
    // (which has not had a chance to run any further than its first await)
    // eventually resolves.
    expect(closeSpy).toHaveBeenCalled();
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);

    startSpy.mockRestore();
    handle.unmount();
    el.remove();
  });
});

describe('mountCommander connect() failure teardown (#7)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('closes the already-open carrier and schedules exactly one retry when connect() throws', async () => {
    // Pin the jitter so the retry lands on exactly the nominal delay.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    // A synchronous throw from start() escapes the `.catch()` on its result and
    // lands in connect()'s catch, with the carrier already open — the case that
    // used to leak the socket and let its later 'close' race a second retry.
    vi.spyOn(TTBoardDevice.prototype, 'start').mockImplementation(() => {
      throw new Error('bootstrap exploded');
    });

    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
    });

    const socket = FakeWebSocket.last;
    const closeSpy = vi.spyOn(socket, 'close');
    socket.serverOpen();
    await flush();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
    expect(el.textContent).toMatch(/bootstrap exploded/);

    // One retry, not two: the leaked socket's own 'close' must not schedule a
    // competing one on top of the catch's.
    await vi.advanceTimersByTimeAsync(2000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    handle.unmount();
    el.remove();
  });
});

describe('mountCommander design list on mount', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test('fetches the fpga design list even when the carrier never answers', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ enabled: null, designs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const el = document.createElement('div');
    document.body.appendChild(el);
    // No serverOpen(): the socket stays CONNECTING, so nothing the REPL would
    // have said (including the ROM's `shuttle=` line) ever arrives.
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'fpga-1', kind: 'fpga' },
      apiBase: '/api/board/fpga-1',
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledWith('/api/board/fpga-1/designs', expect.anything());

    handle.unmount();
    el.remove();
  });

  test('does not fetch a design list for an asic board', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
      apiBase: '/api/board/tt06',
    });
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();

    handle.unmount();
    el.remove();
  });
});

describe('mountCommander connection handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
    // Pin the jitter so a retry lands on exactly the nominal delay.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mount() {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = mountCommander(el, {
      transport: {
        kind: 'websocket',
        url: 'ws://127.0.0.1:8765/serial',
        WebSocketImpl: FakeWebSocket.asImpl(),
      },
      board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
    });
    return {
      el,
      unmount() {
        handle.unmount();
        el.remove();
      },
    };
  }

  function boardSays(text: string) {
    FakeWebSocket.last.serverBinary(Uint8Array.from(text, (c) => c.charCodeAt(0)));
  }

  test('a start() of a replaced connection that finishes late does not make the new one ready', async () => {
    const finish: (() => void)[] = [];
    vi.spyOn(TTBoardDevice.prototype, 'start').mockImplementation(
      () => new Promise<void>((resolve) => finish.push(resolve)),
    );
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();
    FakeWebSocket.last.serverClose(1011, 'board disconnected');
    await vi.advanceTimersByTimeAsync(1100);
    FakeWebSocket.last.serverOpen();
    await flush();
    expect(finish).toHaveLength(2);

    finish[0]();
    await flush();
    expect(el.textContent).toMatch(/Connecting to the board/);
    expect(el.textContent).not.toMatch(/Shuttle:/);

    finish[1]();
    await flush();
    expect(el.textContent).toMatch(/Shuttle:/);
    unmount();
    await vi.advanceTimersByTimeAsync(5000);
  });

  test('a reconnect clears ready: the new connection shows connecting until its own start() is done', async () => {
    const finish: (() => void)[] = [];
    vi.spyOn(TTBoardDevice.prototype, 'start').mockImplementation(
      () => new Promise<void>((resolve) => finish.push(resolve)),
    );
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();
    finish[0]();
    await flush();
    expect(el.textContent).toMatch(/Shuttle:/);

    FakeWebSocket.last.serverClose(1011, 'board disconnected');
    await vi.advanceTimersByTimeAsync(1100);
    FakeWebSocket.last.serverOpen();
    await flush();
    expect(finish).toHaveLength(2);
    expect(el.textContent).toMatch(/Connecting to the board/);
    expect(el.textContent).not.toMatch(/Shuttle:/);
    unmount();
    await vi.advanceTimersByTimeAsync(5000);
  });

  test('a close that the previous device reports late leaves the new connection alone', async () => {
    const start = vi.spyOn(TTBoardDevice.prototype, 'start').mockResolvedValue(undefined);
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();
    const first = start.mock.instances[0] as unknown as TTBoardDevice;
    FakeWebSocket.last.serverClose(1011, 'board disconnected');
    await vi.advanceTimersByTimeAsync(1000);
    FakeWebSocket.last.serverOpen();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);

    first.dispatchEvent(new Event('close'));
    await flush();

    expect(el.textContent).not.toMatch(/Disconnected/);
    expect(el.textContent).toMatch(/Shuttle:/);
    unmount();
  });

  test('Reconnect opens a new connection at once, without the back-off', async () => {
    vi.spyOn(TTBoardDevice.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(TTBoardDevice.prototype, 'close').mockResolvedValue(undefined);
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();

    const button = [...el.querySelectorAll('button')].find((b) => b.textContent === 'Reconnect');
    button!.click();
    await flush();

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(el.textContent).not.toMatch(/Retrying in/);
    unmount();
  });

  test('Reconnect says so while the old connection is still closing', async () => {
    vi.spyOn(TTBoardDevice.prototype, 'start').mockResolvedValue(undefined);
    let closed!: () => void;
    vi.spyOn(TTBoardDevice.prototype, 'close').mockReturnValue(
      new Promise<void>((resolve) => (closed = resolve)),
    );
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();

    [...el.querySelectorAll('button')].find((b) => b.textContent === 'Reconnect')!.click();
    await flush();

    expect(el.textContent).toMatch(/Connecting/);
    expect(FakeWebSocket.instances).toHaveLength(1);
    closed();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    unmount();
  });

  test('unmounting while the carrier is still opening closes it', async () => {
    const { unmount } = mount();
    const socket = FakeWebSocket.last;
    expect(socket.readyState).toBe(FakeWebSocket.CONNECTING);

    unmount();

    expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
  });

  test('Reconnect with no device on the page closes the carrier it was opening or holding', async () => {
    vi.spyOn(TTBoardDevice.prototype, 'start').mockResolvedValue(undefined);
    // The device's own close never finishes: only the carrier's close can end the socket.
    vi.spyOn(TTBoardDevice.prototype, 'close').mockReturnValue(new Promise<void>(() => {}));
    const { el, unmount } = mount();
    const first = FakeWebSocket.last;
    first.serverOpen();
    await flush();
    const reconnect = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === 'Reconnect',
    )!;
    reconnect.click();
    await flush();
    expect(first.readyState).toBe(FakeWebSocket.OPEN);

    // The page no longer offers Reconnect (there is no device): press the old button.
    (reconnect as unknown as { $$click: (ev: Event) => void }).$$click(new Event('click'));
    await flush();

    expect(first.readyState).toBe(FakeWebSocket.CLOSED);
    unmount();
  });

  test('a connection replaced just as its carrier opens is not started', async () => {
    const start = vi.spyOn(TTBoardDevice.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();
    const reconnect = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === 'Reconnect',
    )!;
    const press = () =>
      (reconnect as unknown as { $$click: (ev: Event) => void }).$$click(new Event('click'));
    reconnect.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = FakeWebSocket.last;
    // The second carrier opens, and before the page hears of it Reconnect is pressed
    // again: the second connection is replaced while its carrier is already open.
    second.serverOpen();
    press();
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeWebSocket.instances).toHaveLength(3);
    FakeWebSocket.last.serverOpen();
    await vi.advanceTimersByTimeAsync(100);

    // The first and the third connection were started; the replaced second one was not.
    await vi.advanceTimersByTimeAsync(100);
    expect(start).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(5000);
  });

  test('a connection that fails late does not close the one that replaced it', async () => {
    vi.spyOn(TTBoardDevice.prototype, 'start').mockResolvedValue(undefined);
    // The first device is slow to close, so its Reconnect has not yet opened
    // the next connection when Reconnect is pressed again.
    let deviceClosed!: () => void;
    const stalled = new Promise<void>((resolve) => (deviceClosed = resolve));
    // As the real close() does in the end, it closes the device's carrier.
    vi.spyOn(TTBoardDevice.prototype, 'close').mockImplementation(async function (
      this: TTBoardDevice,
    ) {
      await stalled;
      await this.transport.close();
    });
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();
    const reconnect = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === 'Reconnect',
    )!;
    const press = () =>
      (reconnect as unknown as { $$click: (ev: Event) => void }).$$click(new Event('click'));

    reconnect.click();
    await flush();
    // The page no longer offers Reconnect, so press the button that was there: a
    // second press, before the first connection was taken down.
    press();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = FakeWebSocket.last;
    deviceClosed();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(3);
    const third = FakeWebSocket.last;
    const thirdClosed = vi.spyOn(third, 'close');

    // The second connection fails now, after the third has replaced it.
    second.serverClose(1006, 'gone');
    await flush();

    expect(thirdClosed).not.toHaveBeenCalled();
    third.serverOpen();
    await flush();
    expect(el.textContent).toMatch(/Shuttle:/);

    // Past the back-off: the failed connection left no competing retry behind.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(FakeWebSocket.instances.map((s) => s.readyState)).toEqual([
      FakeWebSocket.CLOSED,
      FakeWebSocket.CLOSED,
      FakeWebSocket.OPEN,
    ]);
    unmount();
    await flush();
    // None stays open once the widget is gone.
    expect(FakeWebSocket.instances.map((s) => s.readyState)).toEqual([
      FakeWebSocket.CLOSED,
      FakeWebSocket.CLOSED,
      FakeWebSocket.CLOSED,
    ]);
  });

  test.each([
    ['that has no SDK', 'tt.sdk_version=unknown\r\n', 100],
    ['that never answers', '', 20_000],
  ])('a board %s keeps its one connection and is told of', async (_, answer, afterMs) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();
    if (answer) boardSays(answer);
    await vi.advanceTimersByTimeAsync(afterMs);

    expect(el.textContent).toMatch(/did not say which Tiny Tapeout SDK it runs/);
    expect(el.textContent).not.toMatch(/older than the/);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.last.readyState).toBe(FakeWebSocket.OPEN);
    unmount();
    // Let the device finish closing while the console is still silenced.
    await vi.advanceTimersByTimeAsync(5000);
  });

  test('shows only that it is connecting until the board has answered and been set up', async () => {
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await vi.advanceTimersByTimeAsync(500);

    expect(el.textContent).toMatch(/Connecting to the board/);
    // Nothing that would act on a board that is not known yet.
    expect(el.textContent).not.toMatch(/Shuttle:|Config|Interact|Pinout|REPL|Reconnect/);
    expect(el.querySelectorAll('button')).toHaveLength(0);

    boardSays('tt.sdk_version=release_v2.0.4\r\n');
    boardSays('raw REPL; CTRL-B to exit\r\n>');
    await vi.advanceTimersByTimeAsync(50);

    expect(el.textContent).not.toMatch(/Connecting to the board/);
    expect(el.textContent).toMatch(/Shuttle:/);
    unmount();
    // Let the device finish closing while the console is still silenced.
    await vi.advanceTimersByTimeAsync(5000);
  });

  test('a board that names its SDK is not warned about', async () => {
    const { el, unmount } = mount();
    FakeWebSocket.last.serverOpen();
    await flush();
    boardSays('tt.sdk_version=release_v2.0.4\r\n');
    boardSays('raw REPL; CTRL-B to exit\r\n>');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(el.textContent).toMatch(/2\.0\.4/);
    expect(el.textContent).not.toMatch(/did not say which/);
    unmount();
    // Let the device finish closing while the console is still silenced.
    await vi.advanceTimersByTimeAsync(5000);
  });
});
