/**
 * Flicker-free rendering for Ink TUI apps.
 *
 * Ink's rendering pipeline erases all previous output before writing new content,
 * causing visible flicker (erase → blank → redraw). This module monkey-patches
 * process.stdout.write to replace that two-phase approach with an overwrite-in-place
 * strategy:
 *
 *   cursor home → write content → clear remaining lines
 *
 * It also wraps each render in DEC synchronized update mode (mode 2026) so
 * terminals that support it (iTerm2, Kitty, WezTerm) buffer the frame atomically.
 */

type WriteCb = (err?: Error | null) => void;
type WriteArgs =
  | [str: string | Uint8Array, cb?: WriteCb]
  | [str: string | Uint8Array, encoding: BufferEncoding, cb?: WriteCb];

let originalWrite: typeof process.stdout.write | undefined;

// Matches Ink's erase patterns:
// 1) eraseLines(N): \x1B[2K(\x1B[1A\x1B[2K)*\x1B[G   (log-update path)
// 2) clearTerminal: \x1B[2J\x1B[3J\x1B[H              (fullscreen path)
const ERASE_RE =
  /^(?:\x1B\[2K(?:\x1B\[1A\x1B\[2K)*\x1B\[G|\x1B\[2J\x1B\[3J\x1B\[H)/;

const CURSOR_HOME = "\x1B[H";
const CLEAR_BELOW = "\x1B[0J";
const SYNC_START = "\x1B[?2026h";
const SYNC_END = "\x1B[?2026l";

export function enableFlickerFreeRendering(): void {
  if (originalWrite) return; // already patched
  originalWrite = process.stdout.write.bind(process.stdout);

  process.stdout.write = function patchedWrite(...args: WriteArgs): boolean {
    const chunk = args[0];
    if (typeof chunk !== "string") {
      return originalWrite!(...(args as Parameters<typeof process.stdout.write>));
    }

    const match = ERASE_RE.exec(chunk);
    if (!match) {
      // Non-render write (cursor hide, alternate buffer, etc.) — pass through
      return originalWrite!(...(args as Parameters<typeof process.stdout.write>));
    }

    // Replace erase sequence with cursor-home, keep the content that follows
    const content = chunk.slice(match[0].length);
    const cleared = content.replace(/\n/g, "\x1B[K\n");
    const frame = SYNC_START + CURSOR_HOME + cleared + CLEAR_BELOW + SYNC_END;

    // Forward encoding/callback from original args
    if (args.length >= 3) {
      return originalWrite!(frame, args[1] as BufferEncoding, args[2] as WriteCb);
    }
    if (typeof args[1] === "function") {
      return originalWrite!(frame, args[1] as WriteCb);
    }
    return originalWrite!(frame);
  } as typeof process.stdout.write;
}

export function disableFlickerFreeRendering(): void {
  if (!originalWrite) return;
  process.stdout.write = originalWrite as typeof process.stdout.write;
  originalWrite = undefined;
}
