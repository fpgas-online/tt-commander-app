# tt-commander-app — fpgas.online fork

This fork lets the [Tiny Tapeout Commander](https://github.com/TinyTapeout/tt-commander-app) drive a
demo board that is plugged into a Raspberry Pi at [tinytapeout.fpgas.online](https://tinytapeout.fpgas.online),
over a WebSocket bridge, instead of a board on your own USB port. Upstream behaviour (WebSerial) is unchanged.

## Two bundles

The site carries two Commanders. It gives a board's page the one that fits the SDK release that the board's boot check
read from it (`sdk` in the check's report, and on the board's page): `Page.commander` in
[fpgas.online-site](https://github.com/fpgas-online/fpgas.online-site/blob/main/ttsite/src/ttsite/boards.py). No board is
configured for either. On 12 December 2026 one board, the Tiny Tapeout 3.5 one, is a legacy one. A page's
`data-commander-js` attribute names the bundle it loads.

|                             | This one                               | The legacy one                                                                                                                           |
| --------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| For boards that run         | SDK 2 or newer, or did not say         | an SDK older than 2: a Tiny Tapeout 3.5 chip works with nothing newer                                                                    |
| Drives the chip             | through the board's SDK                | by the microcontroller's own pins, whatever the SDK                                                                                      |
| Board kinds                 | `asic` and `fpga`                      | `asic`                                                                                                                                   |
| Options of `mountCommander` | all of those below                     | no `board` and no `apiBase`: it learns what it needs from the board                                                                      |
| Branch                      | `fpgas-online`, from upstream's `main` | `legacy-fpgas-online`, from upstream's `legacy`                                                                                          |
| Release tag                 | `embed-vX.Y.Z`                         | `legacy-embed-vX.Y.Z`                                                                                                                    |
| On the site                 | `/static/tt-commander/X.Y.Z/`          | `/static/tt-commander/legacy-X.Y.Z/`, with the same file names inside                                                                    |
| Documented                  | here                                   | [README.legacy-fpgas-online.md](https://github.com/fpgas-online/tt-commander-app/blob/legacy-fpgas-online/README.legacy-fpgas-online.md) |

The rest of this page is about this one.

Both versions are pinned, with their checksums, in
[fpgas.online-infra](https://github.com/fpgas-online/fpgas.online-infra/blob/main/ansible/inventory/host_vars/fpgas.online.yml) (`tt_commander_embed_version`,
`tt_commander_legacy_embed_version`).

## Embedding

```html
<link rel="stylesheet" href="/static/tt-commander/X.Y.Z/tt-commander-embed.css" />
<div id="tt-commander"></div>
<script type="module">
  import { mountCommander } from '/static/tt-commander/X.Y.Z/tt-commander-embed.js';
  mountCommander(document.getElementById('tt-commander'), {
    transport: { kind: 'websocket', url: `wss://${location.host}/ws/board/tt06/serial` },
    board: { slug: 'tt06', kind: 'asic', shuttle: 'tt06' },
    apiBase: '/api/board/tt06',
  });
</script>
```

`mountCommander(el, opts)` returns `{ unmount, refreshDesigns }`:

- `unmount()` — tears the widget down and clears the mount point.
- `refreshDesigns()` — re-fetches the FPGA daemon's design list (`GET ${apiBase}/designs`) into
  the running widget. Call it after an upload completes elsewhere on the host page (e.g. a
  separate "upload design" form), so the project dropdown and pinout tab pick up the new design
  without a full remount. A no-op that resolves immediately for non-`fpga` boards.

Options:

| option      | meaning                                                                                                                                                                                                                                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transport` | `{ kind: 'websocket', url }` — the daemon's `WS /serial`. **WebSocket-only**: WebSerial needs a user gesture per page load, which an embedded widget cannot promise, so the standalone app keeps that job. `WebSocketImpl` may be set to a `WebSocket` double **in tests only** (see `src/transport/testing/FakeWebSocket.ts`). |
| `board`     | `{ slug, kind, shuttle? }` — board identity (`apiBase` is its own option, not part of this). `kind` is `'asic'` or `'fpga'` (`'kianv'` is phase 3, not yet implemented).                                                                                                                                                        |
| `apiBase`   | e.g. `/api/board/<slug>`; required for `kind` `fpga`/`kianv`.                                                                                                                                                                                                                                                                   |
| `chrome`    | `{ header, footer }`, both default `false` when embedded.                                                                                                                                                                                                                                                                       |
| `admin`     | shows maintenance controls (Reset to Bootloader); default `false`.                                                                                                                                                                                                                                                              |
| `csrfToken` | `() => string` returning the host page's CSRF token; sent as `X-CSRFToken` on every non-GET request (enabling a design, loading a library design). Called per request. Unset: no header.                                                                                                                                        |
| `reconnect` | `{ minDelayMs, maxDelayMs }`; defaults 1 s / 30 s.                                                                                                                                                                                                                                                                              |

### What the embed does and does not do to your page

- **It does not inject global styles.** There is no CSS reset: the host page owns `body`,
  typography and colours. The widget scopes what it needs (border-box, the theme font) to its
  own root element, so give the mount point whatever width and spacing your layout wants.
- The page must provide the Roboto font (the bundle does not fetch Google Fonts).
- Each `.js` file ships with its `.js.map` (`tt-commander-embed.js.map` and
  `tt-commander-embed-ReplPanel.js.map`); serve them next to the `.js` files if you want readable stack traces.
- **The bundle is two JavaScript files.** The terminal of the REPL tab (xterm) is a second file,
  `tt-commander-embed-ReplPanel.js`, that the entry fetches the first time a visitor opens that tab. Serve
  every file of the release from one directory, as the tarball unpacks, and import the entry by its plain
  address: the second file finds the entry next to it, and an entry imported with a query string (`?v=…`)
  would be loaded a second time by it. A file that does not arrive shows a message with "Try again" in the
  tab; the retry asks for the file under `?retry=N`.

### Multi-viewer

The daemon fans the board's bytes out to everyone connected, so **everyone connected sees and
can drive the same REPL** — one viewer's `select_design()` changes what every other viewer sees.
The Commander already tolerates unsolicited `tt.*=` lines, so state converges instead of
fighting. Nothing arbitrates access; the host page should say so, e.g. "other people may be
driving this board too".

Mount **one widget per page**: the board, shuttle and design stores are module-global, so a
second `mountCommander(...)` on the same page shares them with the first and the two will
fight over the selected design.

## The `fpga` kind

Boards with `board.kind === 'fpga'` (Tiny Tapeout FPGA emulation boards, driven by a MicroPython
REPL over the same `WS /serial` bridge as `asic`) get a different Config-tab flow, backed by the
daemon's REST endpoints instead of the TinyTapeout shuttle index:

- **Project list**: `GET ${apiBase}/designs`, replacing the ASIC's shuttle-index project
  dropdown. Fetched on mount (so the tab is usable even while the board's REPL is silent),
  again on the ROM's `shuttle=` line — i.e. on every connect and reconnect — and on
  `refreshDesigns()`. There is no mux `Index`/`Subtile` field for `fpga` boards: the daemon
  addresses designs by name, and a design's index is only its position in that list, so the
  selection is re-derived from the daemon's `enabled` name after every load (the REPL's
  `tt.design=` lines report the ASIC mux and are ignored on `fpga` boards). A failure to load
  the list is shown in the Config tab with a **Retry** button.
- **Load design**: the "Load design" button (labelled "Select" on `asic` boards) issues
  `POST ${apiBase}/designs/<name>/enable`. A rejection from the daemon — or a network failure —
  is shown as a dismissible error `Alert` in the Config tab (`props.device.data.designError`),
  the same place ASIC danger-level warnings appear. The button stays busy until the daemon
  answers, so a slow reprogram cannot be fired twice.
- **Project links**: the design's own `docs_url` / `repo_url` from the daemon, each shown only
  when it is non-empty. No `tinytapeout.com/chips/…` page and no feedback form exist for an
  FPGA design, so neither is linked.
- **Pinout tab**: renders directly from the selected design's metadata (`pinout.ui_in` /
  `uo_out` / `uio` from the `/designs` response), with no network fetch to
  `index.tinytapeout.com`. It re-derives whenever the selected design changes or `refreshDesigns()`
  updates the design list, so switching projects or uploading a new one updates the tab live.

### The VGA library source

A third source of designs beside the board's demos and uploads: prebuilt iCE40UP5K bitstreams of
Tiny Tapeout VGA designs, published in the
[VGA archive](https://data.wafer.space/big-storage/tinytapeout-vga-videos/) as
`fpga-library.json` (schema 1). The design spec is
[`docs/superpowers/specs/2026-11-26-fpga-library-source-design.md`](https://github.com/mithro/tinytapeout-vga-videos/blob/main/docs/superpowers/specs/2026-11-26-fpga-library-source-design.md)
in tinytapeout-vga-videos, section 4.

| Route                          | Method | Served by | Used for                                                        |
| ------------------------------ | ------ | --------- | --------------------------------------------------------------- |
| `${apiBase}/designs`           | GET    | daemon    | a top-level `library` key means the daemon supports the library |
| `${apiBase}/library`           | GET    | site      | the normalised index, the only source of library metadata       |
| `${apiBase}/library/<id>/load` | POST   | site      | load one library design (body `{}`)                             |

- **When**: the index is fetched only when `/designs` carries the top-level `library` key, and is
  kept until a load says the id is gone. A 404 `VGA library not published` shows "The VGA library
  is not published yet."; any other failure shows the error with a **Retry** button. The board's
  own designs are listed as soon as `/designs` answers and the index is merged in when it
  arrives, so a slow or failing index never hides them. Concurrent loads share one index request.
- **The list**: the board's demos and uploads in the daemon's order, then every index entry in
  index order, then any library entry the Pi holds that the index does not list (under its name).
  Projects are keyed by (name, source), so a library entry and an upload of the same name are two
  projects. A project's address is its position in this list (`mergeProjects`).
- **Selection**: the project whose name is `/designs`' `enabled` and whose source is what
  `/designs` reports for that name (a name the daemon lists twice resolves demo, then library,
  then upload); `library` when `/designs` does not list the name.
- **`/designs` entries**: a library design is listed in the upload shape (empty strings,
  `pinout: {}`, `clock_hz: null`) plus `source: "library"` and `size`. Its title, author, clock,
  pinout, description, links and badges all come from the index; the Pinout tab reads the index
  entry's `pinout` and `description`.
- **Picker**: search covers title, author, shuttle and macro (a library design's board name and
  its `tt_um_` macro). At most 100 VGA library matches are shown (`PROJECT_LIMIT`), with
  "showing 100 of N VGA library designs; type to narrow" under them; every ASIC project, demo and
  upload that matches is always shown. An upload whose name the board now resolves to a library
  design is shown disabled, marked "hidden by a VGA library design".
- **Load**: a library project calls the site's load route; every other project keeps
  `POST ${apiBase}/designs/<name>/enable`. After a library load the Commander runs `dump_state()`
  (the daemon drove `ui_in` pins behind the REPL), and shows `inputs set: 0x..`, held pins and a
  hidden upload in an info alert (`designNotice`, prefixed with the design's title, shown only
  while that design is selected and enabled). A 404 `no such library design` reloads the index.
  Errors go to `designError`; a `dump_state()` failure after a successful load is only logged.
- **Badges** (the site panel's texts, spec section 1): `timing: <fmax> MHz < <clock> MHz`,
  `timing not met on a secondary clock or path` and, when `pdk_latches` is true (Ruling BJ),
  `PDK latch cells: may not behave as on silicon` and, when the nullable, optional
  `synthesis_differs` is true (Ruling CH; false, null and absent show nothing),
  `Board picture may differ from the preview` are
  warnings; `not hardware-validated`,
  `validated at MCU speed only`, `QSPI emulated`, `video: <verdict>` and `inputs set: 0x..`
  (only when `ui_in` is neither null nor 0) are info. A warning sets `danger_level: 'medium'`
  (the warning icon) with the badges joined by `; ` as the reason; `'high'` is never set, so Load
  is never disabled. Every badge is listed under the selector.

## Issue #7 — reconnect and firmware-version robustness

- The carrier (`WebSocketTransport`) is now always closed as part of every reconnect path, so a
  retry never finds the previous WebSocket still open. That covers both halves of the bug: the
  path that starts because `dev.close()`'s own teardown stalls (e.g. awaiting a REPL response
  that will never arrive once the carrier is already gone), where the carrier is closed
  synchronously in the `close` handler; and a failure _during_ `connect()` after the socket is
  already open, where the catch now closes the carrier and claims its teardown before scheduling
  the retry — otherwise the leaked socket's own `close` scheduled a second, competing retry.
- Firmware-version comparisons (`safeCompareVersions`) no longer throw on a version string they
  can't parse — the firmware reporting `unknown`, or an `fpga` board with no firmware version at
  all — treating it as `0.0.0` instead. The Config tab no longer crashes when it renders a board
  in that state.

## Wire protocol (Pi daemon `fpgas-tt`, `WS /serial`)

- binary frames: board bytes, both directions (the MicroPython REPL);
- server → client text frames: JSON events, e.g. `{"event":"board","present":true,"device":"/dev/ttboard"}`,
  `{"event":"error","error":"board not present"}`;
- close codes: `1011 board disconnected`, `1008 client too slow`, `1001 server shutdown`.

### Reconnection

On close the embed shows the close code and reason, tears the old device and its streams down,
and retries with exponential back-off: `minDelayMs * 2 ** (attempt - 1)`, capped at `maxDelayMs`,
with ±20 % jitter so a roomful of viewers does not stampede a daemon that just came back
(`src/model/backoff.ts`). The attempt counter only resets after a connection that stayed up for
10 s, so a board that flaps open/closed backs off instead of retrying every second. "Retry now"
in the banner reconnects immediately. Each new connection re-runs the REPL bootstrap and clears
the previous board-presence state; daemon `{"event":"error",...}` frames and carrier errors are
shown in a dismissible alert.

### Connecting to a board that is already running

A new connection asks the board for `tt.sdk_version` and goes on the moment it answers; it does not
reset a board that answers. The tries, each given 1 s (the answer crosses the viewer's link, the Pi's
bridge and the board: a 300 ms round trip plus one retransmitted segment is about a second):

1. Ctrl-B, a newline and the question. A board that another viewer's page left in the raw REPL (the
   usual state of a board in use) does not answer a question until it is told to run it; Ctrl-B leaves
   the raw REPL. Ctrl-B only prints the banner again on an empty `>>> ` line; on an empty `...` line
   (somebody has typed `while True:` and Enter and is in the body) it acts as Enter and runs the block,
   and a half-typed line is run by the newline, as before. MicroPython 1.24 ignores a newline at the
   prompt, so a half-typed line is joined to the question and run with it;
2. at 1 s, the same again, for a link that lost the first;
3. at 2 s, Ctrl-C twice (ends a running program), then the question;
4. at 3 s of silence, and only then, the soft reset: Ctrl-C, Ctrl-C, Ctrl-B, Ctrl-D.

The tries do not start with Ctrl-C, although that would abandon a block left at `...`: it also stops a
program another viewer is running, on every connect, which is what this change is for. The cost is that
the first try can run another viewer's unfinished block.

A board that has printed its boot line is asked once a second for up to 6 s and is not interrupted, if
this viewer saw the boot line before it sent Ctrl-C (after Ctrl-C a boot line does not start that wait);
if it is still silent after that, it is reset. **The script is never sent before the board has said it
is in the raw REPL.** An answer to the question does not show that: Ctrl-B can have run a block that
prints the version for ever and reads no input, and a script sent into it fills the board's small input
buffer so that Ctrl-C can no longer arrive (the board then needs a power cycle). So the viewer sends
Ctrl-A alone and waits up to 1 s for `raw REPL; CTRL-B to exit`; if it does not come, Ctrl-C twice and
Ctrl-A, and again (three tries in all). If the banner still does not come, the script is not sent: the
viewer takes the reset path (Ctrl-C, Ctrl-C, Ctrl-B, Ctrl-D). After a reset it sends only Ctrl-A, once a
second for up to 10 s: the SDK takes 3 to 5 s to start, and a Ctrl-C in that time would end its `main.py`
and leave the board without `tt`. If the banner does not come then, the panel says that the board does
not answer. The page shows "Connecting to the board…" and no controls until
this and the loading of the board script (`ttcontrol.py`, which keeps the monitors an earlier load
started) are done. The wait is the same for a board on a USB cable that stays silent (3 s, not 100 ms); a
board that answers at once is not made to wait at all.

**Every command enters the raw REPL itself.** Ctrl-D runs a command in the raw REPL but is the soft
reset at the friendly prompt, and another viewer (or the Pi's daemon, which ends each of its sessions
with Ctrl-B) may have left the board at the prompt since this viewer looked. So each command is sent as
one write, Ctrl-A, the command, Ctrl-D, which no other viewer's bytes can split. In the raw REPL
Ctrl-A prints `raw REPL; CTRL-B to exit` and a prompt and drops a half-filled buffer (MicroPython,
`pyexec.c`); the page leaves that line out of its log and reads the `>OK` that follows it. Button
commands are not confirmed this way and are left as they are. On a board where another viewer left a
half-typed line, the command's Ctrl-A is ignored (it only enters the raw REPL on an empty line), so the
command is joined to that line and silently does not run.

What a second viewer still does to the first one: every viewer's bytes reach the one board and every
board byte reaches every viewer, so the question and its answer appear in the first viewer's REPL and
log; a newline runs a half-typed line; any command (this one's script load included) puts a viewer whose
REPL tab is open into the raw REPL until that tab is opened again; and when a viewer leaves, its teardown
sends Ctrl-C, Ctrl-C, Ctrl-B (which ends another viewer's running program) and `stop_all_monitoring()`
(which stops the monitors for everybody). None of them resets the board.

## Development

```bash
npm ci
npm run lint && npm run typecheck && npx vitest run
npm run build          # standalone app (upstream)
npm run build:embed    # dist/embed/tt-commander-embed.{js,css}
```

Branches: `main` mirrors upstream; `fpgas-online` is the default branch; PRs go there. See `CLAUDE.md`.

## Releases

Tag `embed-vX.Y.Z` on `fpgas-online` → GitHub Release with `tt-commander-embed-X.Y.Z.tar.gz` (+ `.sha256`; the tarball holds the entry, the REPL chunk, their maps, the CSS and `VERSION`),
consumed by `fpgas.online-infra`'s `ttsite` role. A manual `workflow_dispatch` run of the same
workflow builds `0.0.0-dev.<sha>` and uploads it as the `tt-commander-embed-dev` artifact instead
of publishing a release. Only the publishing job of the workflow has `contents: write`.

### 0.6.0

- A board that answers without its Tiny Tapeout SDK, or does not answer, gets a notice that says so and what to do
  (the last part of issue #7).
- A board whose firmware version cannot be read gets that notice too, not the one that its firmware is too old.
- "Reconnect" acts at once, without the back-off. The automatic retries of many viewers spread out at the longest delay too.
- The widget has its own background colour, so its dark text can be read on a dark page.
- One connection's close can no longer touch the next one, and each step of taking a connection down has a time limit.

### 0.5.0

- A badge on library designs whose synthesis differs: `Board picture may differ from the preview`.
- `pdk_latches` is a required field of the library index.

### 0.4.0

- A badge on library designs with PDK latches: `PDK latch cells: may not behave as on silicon`.

### 0.3.0

- The VGA library as a third design source on `fpga` boards: `GET ${apiBase}/library`, loads
  through `POST ${apiBase}/library/<id>/load`, merged project list keyed by (name, source),
  badges, index-driven pinout, search by shuttle and macro, and a 100-option cap in the picker.
- `csrfToken` option: `X-CSRFToken` on every non-GET request.

### 0.2.0

- The `fpga` kind: project list from `${apiBase}/designs`, "Load design" via
  `POST ${apiBase}/designs/<name>/enable`, and a pinout tab driven by design metadata instead of
  the TinyTapeout shuttle index.
- `mountCommander(...)` handle grows `refreshDesigns()`, for the host page to call after an
  upload elsewhere on the page.
- Issue #7: the carrier is now closed on every reconnect path before the retry — including a
  failure during `connect()` itself — and unparseable firmware versions no longer crash the
  Config tab.

### 0.1.0

- Initial fork: `SerialTransport` seam, `WebSocketTransport` bridge to the Pi daemon, and the
  `mountCommander(el, opts)` embeddable build (`asic` boards only).
