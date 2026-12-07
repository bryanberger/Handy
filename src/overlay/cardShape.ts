import type {
  OverlayCardShape,
  StreamPhase,
  StreamTextEvent,
} from "@/bindings";

import type { OverlayState } from "./OverlayCard";

export type { OverlayState };

/**
 * Card morph duration used when the stylesheet cannot be read (a detached
 * document, a test renderer). Kept equal to `--ov-morph-ms`.
 */
const CARD_MORPH_MS_FALLBACK = 460;

/**
 * How long the card's morph between two shapes takes, in milliseconds.
 *
 * Read from `--ov-morph-ms` on the overlay document, not duplicated here. The
 * same property drives `.scard`'s width and border-radius transitions, so the
 * backend's native window morph under Glass lasts exactly as long as the CSS
 * morph it replaces. WebKit can serialize the custom property in seconds.
 */
export function cardMorphMs(
  declared = getComputedStyle(document.documentElement).getPropertyValue(
    "--ov-morph-ms",
  ),
): number {
  const duration = declared.trim();
  const match = /^(\d+(?:\.\d+)?|\.\d+)(ms|s)$/.exec(duration);
  if (!match) return CARD_MORPH_MS_FALLBACK;
  const milliseconds = Number(match[1]) * (match[2] === "s" ? 1000 : 1);
  return Number.isFinite(milliseconds)
    ? Math.round(milliseconds)
    : CARD_MORPH_MS_FALLBACK;
}

/**
 * The Live card's two shape flags, from the two facts that decide them.
 *
 * The one derivation `OverlayCard` renders from and `cardShape` reports from,
 * so the card on screen and the window behind it never disagree. Text beats the
 * working spinner, so a transcript is never squished while finalizing, and only
 * a working stream with nothing to keep collapses to the small pill.
 */
export function liveCardState(
  hasText: boolean,
  working: boolean,
  keepOpen = false,
): { open: boolean; collapsed: boolean } {
  const open = hasText || keepOpen;
  return { open, collapsed: working && !open };
}

/**
 * Which of the five card shapes the overlay is drawing, from the same
 * primitive state `OverlayCard` renders from.
 *
 * Must agree with `OverlayCardShape` and `OverlayCardShape::initial_for` in
 * `src-tauri/src/overlay_geometry.rs`, pinned by `initial_card_shape_matches_card_shape_ts`.
 *
 * An idle stream, nothing captured and no work running, is the resting Live pill.
 */
export function cardShape(
  state: OverlayState,
  streamText: Pick<StreamTextEvent, "committed" | "tentative">,
  phase: StreamPhase,
  keepLiveOpen = false,
): OverlayCardShape {
  if (state === "streaming" || state === "live_notice") {
    const hasText =
      streamText.committed.length > 0 || streamText.tentative.length > 0;
    const { open, collapsed } = liveCardState(
      hasText,
      state === "live_notice" || phase === "working",
      keepLiveOpen,
    );
    if (open) return "live_open";
    if (collapsed) return "live_working";
    return "live_pill";
  }
  if (
    state === "transcribing" ||
    state === "processing" ||
    state === "notice"
  ) {
    return "compact_working";
  }
  return "compact_rest"; // "recording"
}
