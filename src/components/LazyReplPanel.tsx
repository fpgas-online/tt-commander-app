// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026, fpgas.online contributors

import { Alert, Button, Typography } from '@suid/material';
import { ErrorBoundary, Suspense, createMemo, createSignal, lazy } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import type { IReplPanelProps } from './ReplPanel';

/** The file of the REPL's chunk, next to the bundle's entry; set by vite.embed.config.js only. */
declare const __REPL_CHUNK__: string | undefined;

const toPanel = (m: typeof import('./ReplPanel')) => ({ default: m.ReplPanel });

/**
 * Where the chunk is asked for after `failures` failed tries, or null while the
 * plain `import('./ReplPanel')` is the one to use (the first try, and any build
 * that does not define `__REPL_CHUNK__`). A browser remembers that a module's
 * address failed and does not ask for it again, so a retry asks for the same file
 * under a new address. The chunk still finds the entry it shares code with by
 * the entry's plain address.
 */
export function replChunkAddress(failures: number, entry: string): string | null {
  if (failures < 1 || typeof __REPL_CHUNK__ === 'undefined') return null;
  return new URL(`${__REPL_CHUNK__}?retry=${failures}`, entry).href;
}

function fetchReplPanel(failures: number) {
  const address = replChunkAddress(failures, import.meta.url);
  if (address) return import(/* @vite-ignore */ address).then(toPanel);
  return import('./ReplPanel').then(toPanel);
}

// What the REPL tab has loaded so far, kept for the page's life so that closing
// and reopening the tab neither fetches again nor repeats a failed address.
let failures = 0;
let loading: ReturnType<typeof fetchReplPanel> | undefined;
function loadReplPanel() {
  loading ??= fetchReplPanel(failures).catch((error: unknown) => {
    failures += 1;
    loading = undefined;
    throw error;
  });
  return loading;
}

/**
 * The REPL tab, loaded when it is first opened. The terminal (xterm) is the
 * largest part of the bundle and most visitors never open this tab. A browser
 * resolves the chunk's address against the bundle that asks for it, so it is
 * found wherever the bundle is served from.
 */
export function LazyReplPanel(props: IReplPanelProps) {
  const [attempt, setAttempt] = createSignal(0);
  // A new `lazy()` per attempt: a failed one remembers its failure.
  const Panel = createMemo(() => {
    attempt();
    return lazy(loadReplPanel);
  });
  return (
    <ErrorBoundary
      fallback={(error: unknown, reset) => (
        <Alert
          severity="error"
          sx={{ mt: 1 }}
          action={
            <Button
              size="small"
              onClick={() => {
                setAttempt((n) => n + 1);
                reset();
              }}
            >
              Try again
            </Button>
          }
        >
          The REPL could not be loaded ({error instanceof Error ? error.message : String(error)}).
          If trying again does not help, reload the page.
        </Alert>
      )}
    >
      <Suspense fallback={<Typography sx={{ mt: 1 }}>Loading the REPL…</Typography>}>
        <Dynamic component={Panel()} device={props.device} />
      </Suspense>
    </ErrorBoundary>
  );
}
