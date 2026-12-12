// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2024, Tiny Tapeout LTD

import { createStore } from 'solid-js/store';
import { boardInfo } from '~/model/board';
import { deviceState, updateDeviceState } from '~/model/DeviceState';
import { safeCompareVersions } from '~/model/firmware';
import {
  DaemonError,
  enableFpgaDesign,
  loadFpgaDesigns,
  noteLibraryEnabled,
} from '~/model/fpgaDesigns';
import { libraryLoadNotice, loadLibraryDesign, resetFpgaLibrary } from '~/model/fpgaLibrary';
import {
  DesignAddress,
  findProject,
  formatDesignAddress,
  loadShuttle,
  Project,
  shuttle,
} from '~/model/shuttle';
import type { SerialTransport } from '~/transport/SerialTransport';
import { LineBreakTransformer } from '~/utils/LineBreakTransformer';
import ttControl from './ttcontrol.py?raw';

export const frequencyTable = [
  { title: '100 MHz', value: '100000000' },
  { title: '75 MHz', value: '75000000' },
  { title: '50 MHz', value: '50000000' },
  { title: '48 MHz', value: '48000000' },
  { title: '40 MHz', value: '40000000' },
  { title: '31.5 MHz', value: '31500000' },
  { title: '30 MHz', value: '30000000' },
  { title: '25.179 MHz', value: '25178571' },
  { title: '25 MHz', value: '25000000' },
  { title: '24 MHz', value: '24000000' },
  { title: '20 MHz', value: '20000000' },
  { title: '12 MHz', value: '12000000' },
  { title: '10 MHz', value: '10000000' },
  { title: '1 MHz', value: '1000000' },
  { title: '50 kHz', value: '50000' },
  { title: '10 kHz', value: '10000' },
];

export interface ILogEntry {
  sent: boolean;
  text: string;
}

export type FactoryTestStatus = 'idle' | 'running' | 'pass' | 'fail';

export interface IFactoryTestState {
  status: FactoryTestStatus;
  message: string;
}

export type TerminalListener = (data: string) => void;

const MAX_LOG_ENTRIES = 1000;

/**
 * How long close() waits for any one step of its teardown. A board or a
 * carrier that has stopped answering must not keep the carrier open.
 */
const CLOSE_STEP_TIMEOUT_MS = 1000;

async function within<T>(ms: number, what: string, step: Promise<T> | undefined) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([step, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long start() waits for the answer to each of its questions before it
 * asks again in a firmer way. The answer has to cross the viewer's link, the
 * Pi's bridge and the board: with a round trip of 300 ms, a WebSocket that has
 * only just opened and one lost segment (a retransmission after about 1 s) it
 * can take close to a second. Three tries make 3 s of silence before the board
 * is reset, which is not undone.
 */
const ANSWER_WAIT_MS = 1000;

/**
 * What each try sends before the question, gentlest first. Ctrl-B comes first
 * because the commonest state of a board that somebody else is using is the raw
 * REPL, which that viewer's page leaves it in: Ctrl-B leaves it, and at the
 * friendly prompt it only prints the banner again. A board in the raw REPL does
 * not answer a question until it is told to run it (Ctrl-D, which at the
 * friendly prompt is the reset).
 */
const TRIES = [
  '\x02', // Ctrl-B: leaves a raw REPL
  '\x02', // once more, for a link that lost the first
  '\x03\x03', // Ctrl-C twice: ends a program that is running
];

/**
 * A board that has printed its boot line is starting up and answers when it is
 * up: it is asked once a second for this long, and is not interrupted.
 */
const BOOT_WAIT_MS = 6000;

/**
 * How long start() waits for the raw REPL after it has soft-reset the board. The SDK
 * takes 3 to 5 s to start and reads no input in that time. It must not be interrupted:
 * a Ctrl-C ends its main.py, and then the board has no `tt` until its next start.
 */
const RESET_WAIT_MS = 10000;

/** The line the board prints when it enters the raw REPL, with what may precede it on the line. */
// eslint-disable-next-line no-control-regex
const RAW_BANNER = /^[\x04>]*raw REPL; CTRL-B to exit\r?$/;

const QUESTION = 'print(f"tt.sdk_version={tt.version}")\r\n';

type Wait = 'version' | 'boot' | 'timeout';

export class TTBoardDevice extends EventTarget {
  private reader?: ReadableStreamDefaultReader<string>;
  private terminalReader?: ReadableStreamDefaultReader<string>;
  private readableStreamClosed?: Promise<void>;
  private writableStreamClosed?: Promise<void>;
  private writer?: WritableStreamDefaultWriter<string>;

  private terminalDetachedPromise? = Promise.resolve();
  private terminalDetachedResolve?: () => void;
  get terminalDetached() {
    return this.terminalDetachedPromise;
  }

  readonly data;
  private terminalListener: TerminalListener | null = null;
  private setData;
  private waiters = new Set<() => void>();
  private closing = false;
  /**
   * The state reads this viewer asked for and has not had an answer to, oldest first.
   * An answer takes the oldest; the panel takes it over only if it is the answer to the
   * newest read and that read was asked after the last press (true), so that no press is
   * undone and no answer to an older question is taken for the newest.
   */
  private stateReads: boolean[] = [];
  /** How many raw-REPL banners the board has printed: the proof that it is in the raw REPL. */
  private banners = 0;

  constructor(readonly transport: SerialTransport) {
    super();
    const [data, setData] = createStore({
      boot: false,
      version: null as string | null,
      shuttle: null as string | null,
      romCommit: null as string | null,
      /** The board did not take the raw REPL, even after a reset: nothing can be sent to it. */
      unreachable: false,
      logs: [] as ILogEntry[],
      factoryTest: { status: 'idle', message: '' } as IFactoryTestState,
      /** Last failure reported by the FPGA daemon, shown in the Config tab. */
      designError: null as string | null,
      /**
       * What the last VGA library load did beyond loading (inputs set, held pins,
       * a hidden upload): `name` is the design loaded, `text` starts with its title.
       */
      designNotice: null as { name: string; text: string } | null,
    });
    this.data = data;
    this.setData = setData;
  }

  private addLogEntry(entry: ILogEntry) {
    const newLogs = [...this.data.logs, entry];
    if (newLogs.length > MAX_LOG_ENTRIES) {
      newLogs.shift();
    }
    this.setData('logs', newLogs);
  }

  async sendCommand(command: string, log = true) {
    if (log) {
      this.addLogEntry({ text: command, sent: true });
    }
    // Ctrl-A first, in the same write: Ctrl-D runs the command in the raw REPL but
    // is a soft reset at the friendly prompt, and another viewer (or the Pi's
    // daemon) may have left the board there since this viewer last looked.
    await this.writer?.write(`\x01${command}\x04`);
  }

  async syncState() {
    this.stateReads.push(true);
    await this.sendCommand('dump_state()');
  }

  /** Dismisses the daemon error banner. */
  clearDesignError() {
    this.setData('designError', null);
  }

  async selectDesign(design: DesignAddress, clockHz?: number) {
    if (boardInfo.kind === 'fpga' && boardInfo.apiBase) {
      await this.selectFpgaDesign(boardInfo.apiBase, design, clockHz);
      return;
    }
    const clockArg = clockHz != null ? `, ${clockHz}` : '';
    // Subtile projects share their group's mux address, and are selected by the
    // "<address>-<subtile>" string form (firmware 3.1.0 and above).
    const designArg =
      design.subtile != null ? `"${formatDesignAddress(design)}"` : `${design.address}`;
    await this.sendCommand(`select_design(${designArg}${clockArg})`);
  }

  /**
   * FPGA boards have no mux to select on: the Pi daemon reprograms the FPGA
   * with the chosen design instead. Failures are surfaced on the device rather
   * than thrown, so the Config tab can show them.
   */
  private async selectFpgaDesign(apiBase: string, design: DesignAddress, clockHz?: number) {
    this.setData('designError', null);
    this.setData('designNotice', null);
    const project = findProject(shuttle.projects, design);
    if (!project) {
      this.setData('designError', `No design at index ${design.address}`);
      return;
    }
    if (project.source === 'library') {
      await this.loadLibraryProject(apiBase, project);
      return;
    }
    this.addLogEntry({ text: `<<< load design ${project.macro} via daemon >>>`, sent: true });
    try {
      // enableFpgaDesign moves the selection to whatever the daemon reports as
      // enabled, so nothing is updated optimistically here.
      await enableFpgaDesign(apiBase, project.macro, clockHz);
    } catch (e) {
      // A daemon rejection arrives as DaemonError; a dead network as a TypeError.
      this.setData('designError', e instanceof DaemonError ? e.message : String(e));
    }
  }

  /**
   * A VGA library design is loaded by the host site, which fetches it from the
   * archive, pushes it to the Pi and enables it with the index's clock and
   * inputs. The daemon drives `ui_in` pins behind the REPL's back, so the board
   * state is re-read afterwards.
   */
  private async loadLibraryProject(apiBase: string, project: Project) {
    this.addLogEntry({ text: `<<< load library design ${project.macro} via site >>>`, sent: true });
    try {
      const result = await loadLibraryDesign(apiBase, project.macro);
      noteLibraryEnabled(result.enabled);
      const notice = libraryLoadNotice(result);
      this.setData(
        'designNotice',
        notice ? { name: result.enabled, text: `${project.title}: ${notice}` } : null,
      );
    } catch (e) {
      if (e instanceof DaemonError && e.status === 404 && e.error === 'no such library design') {
        // The index was republished without this design since the list was fetched.
        this.setData(
          'designError',
          `${project.title} is no longer in the VGA library; the list has been reloaded`,
        );
        resetFpgaLibrary();
        await loadFpgaDesigns(apiBase);
        return;
      }
      this.setData('designError', e instanceof DaemonError ? e.message : String(e));
      return;
    }
    // The load succeeded; a REPL write failing afterwards is not a failed load.
    try {
      await this.syncState();
    } catch (e) {
      this.addLogEntry({
        text: `<<< dump_state() after the load failed: ${String(e)} >>>`,
        sent: false,
      });
    }
  }

  async setClock(hz: number) {
    let freqArg = '';
    if (
      this.data.version &&
      safeCompareVersions(this.data.version, '2.0.4') >= 0 &&
      safeCompareVersions(this.data.version, '3.0.0alpha0') < 0
    ) {
      freqArg = `, max_rp2040_freq=200_000_000`;
    }
    await this.sendCommand(`set_clock_hz(${hz}${freqArg})`);
  }

  async writeConfig(design: string, clock: number) {
    await this.sendCommand(`write_config(r"${design}", ${clock})`);
  }

  async factorySetup() {
    this.setData('factoryTest', { status: 'running', message: '' });
    this.addLogEntry({ text: '<<< factory setup >>>', sent: true });
    await this.sendCommand('run_factory_test()');
  }

  async bootloader() {
    await this.sendCommand('import machine; machine.bootloader()');
  }

  async enableUIIn(enable: boolean) {
    await this.sendCommand(`enable_ui_in(${enable ? 'True' : 'False'})`);
  }

  async writeUIIn(value: number) {
    // Every read asked so far answers with the board as it was before this press.
    this.stateReads = this.stateReads.map(() => false);
    await this.sendCommand(`write_ui_in(0b${value.toString(2).padStart(8, '0')})`);
  }

  async monitorUoOut(enable: boolean) {
    const monitorFreq = 10;
    await this.sendCommand(`monitor_uo_out(${enable ? monitorFreq : '0'})`);
  }

  async stopAllMonitoring() {
    await this.sendCommand('stop_all_monitoring()', false);
  }

  async resetProject() {
    await this.sendCommand('reset_project()');
  }

  async manualClock() {
    await this.sendCommand('manual_clock()');
  }

  async attachTerminal(listener: TerminalListener) {
    this.terminalDetachedPromise = new Promise((resolve) => {
      this.terminalDetachedResolve = resolve;
    });
    await this.stopAllMonitoring();
    this.writer?.write('\x02'); // Send Ctrl+B to exit RAW REPL mode.
    this.terminalListener = listener;
  }

  async detachTerminal() {
    this.terminalListener = null;
    await this.writer?.write('\x03\x03'); // Send Ctrl+C twice to stop any running program.
    await this.syncState(); // enters the raw REPL, as every command does
    this.terminalDetachedResolve?.();
  }

  async terminalWrite(data: string) {
    await this.writer?.write(data);
  }

  private processInput(line: string) {
    if (line.startsWith('BOOT: ')) {
      this.setData('boot', true);
      this.wake();
      return;
    }

    const [name, value] = line.split(/=(.+)/);
    switch (name) {
      case 'tt.sdk_version':
        this.setData('version', value.replace(/^release_v/, ''));
        this.wake();
        break;

      case 'tt.mode':
        updateDeviceState({ uiInEnabled: value === 'ASIC_RP_CONTROL' });
        break;

      // Comes after tt.mode. In manual mode these are the board's switches, which
      // are not what this panel drives.
      case 'tt.ui_in': {
        // Only the answer to the newest read counts, and only if no press came after it was asked.
        const fresh = this.stateReads.shift() === true && this.stateReads.length === 0;
        if (fresh && deviceState.uiInEnabled && /^\d+\r?$/.test(value ?? '')) {
          const bits = parseInt(value, 10);
          updateDeviceState({
            uiIn: ['0', '1', '2', '3', '4', '5', '6', '7'].filter((_, i) => bits & (1 << i)),
          });
        }
        break;
      }

      case 'tt.uo_out':
        updateDeviceState({ uoOutValue: parseInt(value, 10) });
        break;

      // The REPL reports the ASIC mux address, which means nothing on an FPGA
      // board: there the daemon's `enabled` design name drives the selection
      // (see syncSelectionToEnabled in ~/model/fpgaDesigns).
      case 'tt.design':
        if (boardInfo.kind !== 'fpga') {
          updateDeviceState({ selectedDesign: parseInt(value, 10) });
        }
        break;

      case 'tt.subtile': {
        if (boardInfo.kind === 'fpga') {
          break;
        }
        // Reported as -1 (or NaN on a mangled line) when the design isn't a subtile.
        const subtile = parseInt(value, 10);
        updateDeviceState({ selectedSubtile: subtile >= 0 ? subtile : null });
        break;
      }

      case 'tt.clk_freq':
        updateDeviceState({ clockHz: parseInt(value, 10) });
        break;

      case 'shuttle':
        this.setData('shuttle', value);
        if (boardInfo.kind === 'fpga' && boardInfo.apiBase) {
          // FPGA boards have no shuttle index; their designs come from the Pi daemon.
          void loadFpgaDesigns(boardInfo.apiBase);
        } else {
          loadShuttle(value);
        }
        break;

      case 'commit':
        this.setData('romCommit', value);
        break;

      case 'factory_test':
        if (value === 'OK') {
          this.setData('factoryTest', { status: 'pass', message: '' });
        }
        break;

      case 'error':
        if (value.startsWith('factory_test_clocking')) {
          this.setData('factoryTest', { status: 'fail', message: value });
        }
        break;
    }
  }

  /** Ends every wait that is under way: the answer will not come, or does not matter. */
  private wake() {
    for (const w of [...this.waiters]) w();
  }

  /**
   * Waits until the board has said its version, or (when `bootCounts`) printed
   * its boot line, or `ms` have passed, or the device is closing.
   */
  private waitForAnswer(ms: number, bootCounts: boolean): Promise<Wait> {
    const now = (): Wait | null =>
      this.data.version != null ? 'version' : bootCounts && this.data.boot ? 'boot' : null;
    const already = now();
    if (already) return Promise.resolve(already);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(now() ?? 'timeout');
      };
      const check = () => {
        if (now() || this.closing) done();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(check);
    });
  }

  /**
   * Asks the board for its SDK version, gently first, and resolves true as soon
   * as it answers. It resolves false only for a board that stayed silent through
   * every try, which is the only board that should be reset. A board that is
   * booting is asked once a second until it answers, and not interrupted.
   */
  private async askForVersion(): Promise<boolean> {
    let waited: Wait = 'timeout';
    let interrupted = false;
    for (const prefix of TRIES) {
      if (this.closing) return false;
      if (prefix.includes('\x03')) interrupted = true;
      // The leading newline gives the question a fresh prompt.
      await this.writer?.write(`${prefix}\n${QUESTION}`);
      waited = await this.waitForAnswer(ANSWER_WAIT_MS, true);
      if (waited !== 'timeout') break;
    }
    // A board that was sent Ctrl-C was not left alone to boot: it is not waited for.
    if (waited === 'boot' && !interrupted) {
      const until = Date.now() + BOOT_WAIT_MS;
      while (this.data.version == null && Date.now() < until && !this.closing) {
        await this.writer?.write(`\n${QUESTION}`);
        await this.waitForAnswer(ANSWER_WAIT_MS, false);
      }
    }
    return this.data.version != null;
  }

  /** The soft reset for a board that does not answer. */
  private async softReset() {
    // Send Ctrl+C twice to stop any running program,
    // followed by Ctrl+B to exit RAW REPL mode (if it was entered),
    // and finally Ctrl+D to soft reset the board.
    await this.writer?.write('\x03\x03\x02');
    if (this.closing) return;
    await this.writer?.write('\x04');
  }

  /**
   * Gets the board into the raw REPL and waits for it to say so (its banner).
   * Ctrl-A alone first; if the banner does not come, Ctrl-C twice and Ctrl-A again.
   * A board that has just been reset is only asked with Ctrl-A, once a second.
   */
  private async enterRawRepl(afterReset: boolean): Promise<boolean> {
    const until = Date.now() + (afterReset ? RESET_WAIT_MS : 3 * ANSWER_WAIT_MS);
    for (let i = 0; i === 0 || Date.now() < until; i++) {
      if (this.closing) return false;
      const seen = this.banners;
      await this.writer?.write(i && !afterReset ? '\x03\x03\x01' : '\x01');
      if (await this.waitForBanner(seen, ANSWER_WAIT_MS)) return true;
    }
    return false;
  }

  private waitForBanner(seen: number, ms: number): Promise<boolean> {
    if (this.banners !== seen) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(this.banners !== seen);
      };
      const check = () => {
        if (this.banners !== seen || this.closing) done();
      };
      const timer = setTimeout(done, ms);
      this.waiters.add(check);
    });
  }

  async start() {
    void this.run();

    const textEncoderStream = new TextEncoderStream();
    this.writer = textEncoderStream.writable.getWriter();
    this.writableStreamClosed = textEncoderStream.readable.pipeTo(this.transport.writable);
    // The pipe rejects when the carrier goes away (a remote transport can drop
    // at any moment); close() still awaits it, this only keeps the rejection
    // from surfacing as an unhandled one when close() is never reached.
    this.writableStreamClosed.catch(() => {});
    let reset = false;
    if (this.data.version == null && !(await this.askForVersion())) {
      if (this.closing) return;
      await this.softReset();
      reset = true;
    }
    // The script is sent only to a board that has said it is in the raw REPL. A board
    // that answered the question may be running something that never reads its input
    // (an unfinished block that Ctrl-B ran, say): the script would fill its input buffer
    // and Ctrl-C could no longer arrive.
    let raw = await this.enterRawRepl(reset);
    if (!raw && !reset && !this.closing) {
      await this.softReset();
      raw = await this.enterRawRepl(true);
    }
    if (this.closing) return;
    if (!raw) {
      this.setData('unreachable', true);
      return;
    }
    // Ctrl-A again, in the same write as the script: another viewer may have left the raw
    // REPL since the banner, and the script would then be typed at the prompt.
    await this.sendCommand(ttControl, false);
    await this.sendCommand('read_rom()');
    await this.syncState();
  }

  private async run() {
    const { transport } = this;

    function cleanupRawREPL(value: string) {
      /* eslint-disable no-control-regex */
      return (
        value
          // Remove the OK responses (each command's Ctrl-A makes the board print the
          // banner and a prompt before its OK):
          .replace(/^(\x04*>OK)+\x04*/, '')
          // Remove ANSI escape codes:
          .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
      );
      /* eslint-enable no-control-regex */
    }

    // `readable` is typed non-null, but the Web Serial spec nulls a port's
    // readable after a fatal error, so re-check it before re-piping.
    outer: while (transport.state !== 'closed' && transport.readable) {
      const textDecoder = new TextDecoderStream();
      this.readableStreamClosed = transport.readable.pipeTo(textDecoder.writable);
      this.readableStreamClosed.catch(() => {}); // see start(): close() still awaits it
      const [stream1, stream2] = textDecoder.readable.tee();
      this.reader = stream1
        .pipeThrough(new TransformStream(new LineBreakTransformer()))
        .getReader();

      this.terminalReader = stream2.getReader();
      // The terminal branch of the tee errors together with the branch read
      // below, which handles it; without this catch the carrier dropping would
      // surface as an unhandled rejection in the host page's console.
      this.processTerminalStream(this.terminalReader).catch((error: unknown) => {
        console.debug('Terminal stream ended:', error);
      });

      try {
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const { value, done } = await this.reader.read();
          if (done) {
            this.reader.releaseLock();
            // A transport's readable ends exactly once (unlike a WebSerial port,
            // which upstream re-checks in a loop); do not re-pipe a finished stream.
            break outer;
          }
          if (value && !this.terminalListener) {
            // Every command enters the raw REPL again, and the board says so each
            // time: that line is not news, and would fill the log.
            if (RAW_BANNER.test(value)) {
              this.banners += 1;
              this.wake();
              continue;
            }
            const cleanValue = cleanupRawREPL(value);
            this.processInput(cleanValue);
            this.addLogEntry({ text: cleanValue, sent: false });
          }
        }
      } catch (error) {
        console.error('SerialReader error:', error);
        this.dispatchEvent(new Event('close'));
      } finally {
        this.reader.releaseLock();
      }
    }
  }

  async processTerminalStream(reader: ReadableStreamDefaultReader<string>) {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        reader.releaseLock();
        return;
      }
      if (value) {
        if (this.terminalListener) {
          this.terminalListener(value);
        }
      }
    }
  }

  async close() {
    this.closing = true;
    this.wake();
    // Every step here can reject once the carrier is gone (cancelling an
    // errored reader, writing to or closing a broken writer, closing a socket
    // that already died). No single failure may abort the rest of the
    // teardown, or streams stay locked and the next connection leaks them.
    // Nor may a step that never settles: each one is given a limited time. On a
    // carrier that has already gone every step fails, which is how a normal
    // disconnect looks from here, so the failures are debug output.
    const step = async (what: string, run: () => Promise<unknown> | undefined) => {
      try {
        await within(CLOSE_STEP_TIMEOUT_MS, what, run());
      } catch (e) {
        console.debug(`close: ${what}:`, e);
      }
    };
    await step('cancel the reader', () => this.reader?.cancel());
    await step('cancel the terminal reader', () => this.terminalReader?.cancel());
    await step('end the readable', () => this.readableStreamClosed);
    await step('stop monitoring', () => this.stopAllMonitoring());
    // Stop any running code and exit the RAW REPL mode.
    await step('leave the raw REPL', () => this.writer?.write('\x03\x03\x02'));
    await step('close the writer', () => this.writer?.close());
    await step('end the writable', () => this.writableStreamClosed);
    await step('close the transport', () => this.transport.close());
    this.dispatchEvent(new Event('close'));
  }
}
