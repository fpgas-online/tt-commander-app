import { Stack, Typography } from '@suid/material';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { onCleanup, onMount } from 'solid-js';
import { TTBoardDevice } from '~/ttcontrol/TTBoardDevice';

export interface IReplPanelProps {
  device: TTBoardDevice;
}

export function ReplPanel(props: IReplPanelProps) {
  let ref!: HTMLDivElement;
  let terminal: Terminal;

  onMount(async () => {
    terminal = new Terminal({});
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    // eslint-disable-next-line solid/reactivity
    const { device } = props;

    device.attachTerminal((data) => terminal.write(data));

    terminal.onData((data) => {
      device.terminalWrite(data);
    });

    const opening = setTimeout(() => {
      terminal.open(ref);
      fitAddon.fit();
      // The panel may arrive late (it is loaded when its tab is first opened):
      // take the focus only while it is where the click on the tab left it, on
      // that tab or nowhere, and not from a field the visitor has moved to.
      const active = document.activeElement;
      const onTab =
        active instanceof HTMLButtonElement &&
        (ref.closest('section') ?? document.body).contains(active);
      if (!active || active === document.body || onTab) terminal.focus();
    });

    onCleanup(() => {
      // Unmounted before it opened: there is nothing to open any more.
      clearTimeout(opening);
      // On a connection that is gone there is nothing left to put back.
      device.detachTerminal().catch((e) => console.warn('tt-commander: detach failed', e));
      terminal.dispose();
    });
  });

  return (
    <Stack>
      <div ref={ref!} />
      <Typography marginTop={0.5}>
        REPL tip: use <strong>Ctrl+E</strong> to enter paste mode, <strong>Ctrl+Shift+V</strong> to
        paste.
        <br />
        See the{' '}
        <a
          href="https://github.com/TinyTapeout/tt-micropython-firmware?tab=readme-ov-file#quick-start"
          target="_blank"
        >
          SDK documentation
        </a>{' '}
        for reference.
      </Typography>
    </Stack>
  );
}
