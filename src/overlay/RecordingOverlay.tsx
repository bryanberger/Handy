import { emit, listen } from "@tauri-apps/api/event";
import React, { useCallback, useEffect, useRef, useState } from "react";
import "./RecordingOverlay.css";
import { commands, events } from "@/bindings";
import type {
  ResolvedOverlayTheme,
  Notice,
  StreamPhase,
  StreamPhaseEvent,
  StreamTextEvent,
  StreamWorkKind,
  WaveformStyle,
} from "@/bindings";
import { useTranslation } from "react-i18next";
import i18n, { syncLanguageFromSettings } from "@/i18n";
import { noticeDisplay } from "@/lib/notices";
import type { ModelStateEvent } from "@/lib/types/events";
import {
  applyOverlayTheme,
  BOOLEAN_INHERIT,
  getStoredOverlayTheme,
  storeOverlayTheme,
  switchToken,
  WAVEFORM_STYLE_INHERIT,
  waveformStyleToken,
} from "@/lib/overlayTheme";
import { getLanguageDirection } from "@/lib/utils/rtl";
import OverlayCard, { type OverlayState } from "./OverlayCard";
import { useCardShapeReporter } from "./useCardShapeReporter";
import { LEVEL_BUCKETS } from "./waveform/waveformLane";
import {
  drawnWaveformStyle,
  isCanvasWaveformStyle,
} from "./waveform/waveformStyles";
const isNoticeState = (state: OverlayState) =>
  state === "notice" || state === "live_notice";

// Number of reactive bars in the waveform (the simple, smoothed style shared by
// every overlay form). Mic levels arrive as LEVEL_BUCKETS FFT buckets; we take
// the first N.
const WAVE_BARS = 9;
const SLOW_MODEL_LOAD_MS = 2000;
const OVERLAY_FADE_MS = 200;

/** The theme facts this component keeps in state, because the card's markup
 *  reads them rather than a custom property. */
interface OverlayThemeFacts {
  /** Whether the effective Material is Glass. Gates the card-shape reports. */
  glass: boolean;
  /** `show_waveform`, unset meaning shown. */
  showWaveform: boolean;
  /** `show_cancel`, unset meaning shown. */
  showCancel: boolean;
  /** `waveform_style`, unset meaning today's bars. */
  waveformStyle: WaveformStyle;
}

// The resolved theme can come from the localStorage mirror, which bypasses
// Rust, so the two switches go through the apply layer's re-validation like
// every number and colour it paints.
const themeFacts = (resolved: ResolvedOverlayTheme): OverlayThemeFacts => ({
  glass: resolved.effective_material === "glass",
  showWaveform: switchToken(resolved.theme, "show_waveform"),
  showCancel: switchToken(resolved.theme, "show_cancel"),
  waveformStyle: waveformStyleToken(resolved.theme),
});

// Paint a resolved overlay theme and report the facts the markup needs.
const paintOverlayTheme = (
  resolved: ResolvedOverlayTheme,
): OverlayThemeFacts => {
  applyOverlayTheme(document.documentElement, resolved);
  return themeFacts(resolved);
};

const RecordingOverlay: React.FC = () => {
  const { t } = useTranslation();
  const [isVisible, setIsVisible] = useState(false);
  const [showRevision, setShowRevision] = useState(0);
  const [state, setState] = useState<OverlayState>("recording");
  // `Stream::play()` returning does not mean hardware callbacks are flowing.
  // Stay visually in an arming state until the backend processes the first
  // actual microphone sample chunk.
  const [captureReady, setCaptureReady] = useState(false);
  // Recording starts while the model loads in the background. Say so, otherwise
  // a cold start looks like an empty Live preview that ignores speech, then a
  // hung "Transcribing..." spinner. Once recording stops, any in-flight load is
  // the wait, so the working label reflects it immediately; the Live notice
  // waits for the load to be slow so fast loads don't flash it mid-speech.
  const [modelLoading, setModelLoading] = useState(false);
  const [modelLoadSlow, setModelLoadSlow] = useState(false);
  const modelLoadTimerRef = useRef<ReturnType<typeof setTimeout>>();
  // Latched per Live session: once the loading notice has opened the panel, keep
  // it open after the load so it doesn't collapse and reopen when text arrives.
  const [loadNoticeShown, setLoadNoticeShown] = useState(false);
  const [levels, setLevels] = useState<number[]>(Array(WAVE_BARS).fill(0));
  const [streamText, setStreamText] = useState<StreamTextEvent>({
    committed: "",
    tentative: "",
  });
  const [phase, setPhase] = useState<StreamPhase>("listening");
  const [workKind, setWorkKind] = useState<StreamWorkKind>("transcribing");
  const [elapsed, setElapsed] = useState(0);
  // Bumped on each new streaming session so the Live card remounts fresh (replays
  // the pop-in, and never animates in from the previous panel's open size).
  const [session, setSession] = useState(0);
  // Overlay placement (top vs bottom of the screen). The Live panel grows downward
  // from a top overlay (oldest line under the pill) and upward from a bottom one.
  const [position, setPosition] = useState<"top" | "bottom">("bottom");
  // The theme facts the markup reads, from the resolved theme painted below:
  // whether Glass is in effect (which gates the card-shape reports) and which
  // of the row's two elements the theme keeps.
  const [theme, setTheme] = useState<OverlayThemeFacts>({
    glass: false,
    showWaveform: BOOLEAN_INHERIT.show_waveform,
    showCancel: BOOLEAN_INHERIT.show_cancel,
    waveformStyle: WAVEFORM_STYLE_INHERIT,
  });
  // Bumped on every repaint, so a canvas waveform style re-reads the colours
  // and the two waveform lengths it caches. A number rather than the facts
  // object above, because a repaint that changes no fact still moves a colour.
  const [themeRevision, setThemeRevision] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const fadeTimerRef = useRef<ReturnType<typeof setTimeout>>();

  const smoothedLevelsRef = useRef<number[]>(Array(LEVEL_BUCKETS).fill(0));
  // Whether the waveform is on a canvas, read by the microphone listener,
  // which is registered once and cannot see the state above.
  const canvasWaveformRef = useRef(false);
  // The browser gave no 2D context, so every style falls back to the bars. Kept
  // here, not in the card: the bars are fed from the level state above, which a
  // canvas style skips, so a card falling back on its own would draw bars
  // frozen at zero for the rest of the session. Cleared when the style changes,
  // so one failure is not carried into a later choice.
  const [canvasUnavailable, setCanvasUnavailable] = useState(false);
  const canvasUnavailableRef = useRef(false);
  const paintedStyleRef = useRef<WaveformStyle>(WAVEFORM_STYLE_INHERIT);
  const reportCanvasUnavailable = useCallback(() => {
    canvasUnavailableRef.current = true;
    canvasWaveformRef.current = false;
    setCanvasUnavailable(true);
  }, []);
  const direction = getLanguageDirection(i18n.language);

  useEffect(() => {
    const setupEventListeners = async () => {
      // Every repaint lands here: it holds the facts the markup reads, tells
      // the microphone listener whether a canvas is drawing, and moves the
      // revision a canvas style re-measures on.
      let paintedTheme = getStoredOverlayTheme();
      const painted = (resolved: ResolvedOverlayTheme, persist = false) => {
        paintedTheme = resolved;
        const facts = paintOverlayTheme(resolved);
        if (persist) storeOverlayTheme(resolved);
        // A style the user just picked deserves a fresh try at a canvas.
        if (paintedStyleRef.current !== facts.waveformStyle) {
          paintedStyleRef.current = facts.waveformStyle;
          canvasUnavailableRef.current = false;
          setCanvasUnavailable(false);
        }
        setTheme(facts);
        canvasWaveformRef.current = isCanvasWaveformStyle(
          drawnWaveformStyle(facts.waveformStyle, canvasUnavailableRef.current),
        );
        setThemeRevision((revision) => revision + 1);
      };
      const unlistenNotice = await listen<Notice>("overlay-notice", (event) => {
        clearTimeout(fadeTimerRef.current);
        setNotice(event.payload);
      });

      let showRevision = 0;
      const unlistenShow = await listen("show-overlay", async (event) => {
        const revision = ++showRevision;
        const overlayState = event.payload as OverlayState;
        clearTimeout(fadeTimerRef.current);
        if (!isNoticeState(overlayState)) setNotice(null);
        // Reset synchronously before settings I/O. A fast microphone can emit
        // recording-ready while the awaits below are in flight; resetting after
        // them would overwrite that event and leave the overlay stuck arming.
        if (overlayState === "recording" || overlayState === "streaming") {
          setCaptureReady(false);
          smoothedLevelsRef.current = Array(LEVEL_BUCKETS).fill(0);
          setLevels(Array(WAVE_BARS).fill(0));
          setStreamText({ committed: "", tentative: "" });
        }

        await syncLanguageFromSettings();
        if (revision !== showRevision) return;
        // The Live panel flows downward from a top overlay and upward from a
        // bottom one; read the placement so the layout can flip to match.
        // This pulls the overlay theme alongside it, one round trip for both,
        // so the card paints the same resolved theme the backend holds.
        try {
          const [settings, resolved] = await Promise.all([
            commands.getAppSettings(),
            commands.getResolvedOverlayTheme(),
          ]);
          if (revision !== showRevision) return;
          if (settings.status === "ok") {
            setPosition(
              settings.data.overlay_position === "top" ? "top" : "bottom",
            );
          }
          if (resolved.status === "ok") {
            // Painted here, not in an effect. The custom properties and
            // `data-material` must be on the root before the first painted
            // frame, which an effect would leave to React's batching.
            painted(resolved.data, true);
          }
        } catch {
          // Keep the previous/default placement and theme if either read fails.
        }
        if (revision !== showRevision) return;
        setState(overlayState);
        if (overlayState === "streaming") {
          setPhase("listening");
          setWorkKind("transcribing");
          setElapsed(0);
          setLoadNoticeShown(false);
          setSession((s) => s + 1); // remount the card fresh for this session
        }
        setShowRevision(revision);
        setIsVisible(true);
      });

      const unlistenHide = await listen("hide-overlay", () => {
        showRevision++;
        setIsVisible(false);
        setCaptureReady(false);
        // A notice keeps rendering while it fades. Dropping the transcript here
        // stops a later notice from showing an old session's text.
        clearTimeout(fadeTimerRef.current);
        fadeTimerRef.current = setTimeout(() => {
          setNotice(null);
          setStreamText({ committed: "", tentative: "" });
        }, OVERLAY_FADE_MS);
      });

      const unlistenReady = await listen("recording-ready", () => {
        setElapsed(0);
        setCaptureReady(true);
      });

      const unlistenLevel = await listen<number[]>("mic-level", (event) => {
        const newLevels = event.payload as number[];
        // Exponential smoothing across every bucket, then take the first N
        // bars for the shared waveform.
        const smoothed = smoothedLevelsRef.current.map((prev, i) => {
          const target = newLevels[i] || 0;
          return prev * 0.7 + target * 0.3;
        });
        smoothedLevelsRef.current = smoothed;
        // A canvas style reads the ref inside its own animation loop, so it
        // skips this state update: those styles cost fewer React renders than
        // the bars, which are DOM elements and need one per frame.
        if (!canvasWaveformRef.current) setLevels(smoothed.slice(0, WAVE_BARS));
      });

      const unlistenStream = await events.streamTextEvent.listen((event) => {
        setStreamText(event.payload);
      });

      // The theme can change while the overlay is visible (a token committed
      // in the Appearance tab), so repaint on every push too.
      const unlistenTheme = await events.resolvedOverlayTheme.listen((event) =>
        painted(event.payload, true),
      );

      // The same repaint for a theme still being edited. A draft arrives per
      // animation frame while a slider is dragged, so this handler only paints.
      const unlistenDraft = await events.overlayThemeDraft.listen((event) =>
        painted(event.payload.resolved),
      );

      const repaintForAppTheme = () => {
        requestAnimationFrame(() => {
          if (paintedTheme) painted(paintedTheme);
          else setThemeRevision((revision) => revision + 1);
        });
      };
      const unlistenAppTheme = await listen(
        "theme-changed",
        repaintForAppTheme,
      );
      const systemTheme = matchMedia("(prefers-color-scheme: dark)");
      systemTheme.addEventListener("change", repaintForAppTheme);

      const unlistenPhase = await events.streamPhaseEvent.listen((event) => {
        const payload: StreamPhaseEvent = event.payload;
        setPhase(payload.phase);
        if (payload.kind) setWorkKind(payload.kind);
      });

      // The backend ends every `loading_started` with exactly one of completed
      // or failed, so only those end a load. Other events (e.g. `unloaded` from
      // the idle watcher) aren't ordered against an in-flight load and must not
      // clear it.
      const unlistenModel = await listen<ModelStateEvent>(
        "model-state-changed",
        (event) => {
          const type = event.payload.event_type;
          if (type === "loading_started") {
            clearTimeout(modelLoadTimerRef.current);
            setModelLoading(true);
            setModelLoadSlow(false);
            modelLoadTimerRef.current = setTimeout(
              () => setModelLoadSlow(true),
              SLOW_MODEL_LOAD_MS,
            );
          } else if (
            type === "loading_completed" ||
            type === "loading_failed"
          ) {
            clearTimeout(modelLoadTimerRef.current);
            setModelLoading(false);
            setModelLoadSlow(false);
          }
        },
      );
      // Tauri delivers events only to webviews already listening, so any
      // show before this point was dropped. This lets the backend re-run a
      // missed one, so the first preview after launch is not an empty window.
      void emit("overlay-webview-ready");

      return () => {
        unlistenNotice();
        unlistenShow();
        unlistenHide();
        unlistenReady();
        unlistenLevel();
        unlistenStream();
        unlistenTheme();
        unlistenDraft();
        unlistenAppTheme();
        systemTheme.removeEventListener("change", repaintForAppTheme);
        unlistenPhase();
        unlistenModel();
        clearTimeout(modelLoadTimerRef.current);
        clearTimeout(fadeTimerRef.current);
      };
    };

    setupEventListeners();
  }, []);

  // Elapsed capture timer starts only once microphone samples are flowing.
  useEffect(() => {
    if (state !== "streaming" || !isVisible || !captureReady) return;
    const id = setInterval(() => setElapsed((e) => e + 1), 1000);
    return () => clearInterval(id);
  }, [state, isVisible, captureReady]);

  // Keep the Live panel open after a slow load until work starts or text arrives.
  useEffect(() => {
    if (modelLoadSlow && state === "streaming") setLoadNoticeShown(true);
  }, [modelLoadSlow, state, session]);

  const shownNotice = isNoticeState(state) ? notice : null;
  const hasText = Boolean(streamText.committed || streamText.tentative);
  const noticeDisplayInfo = shownNotice
    ? noticeDisplay(shownNotice.code)
    : null;
  const noticeDetail =
    state === "live_notice" && shownNotice && !hasText
      ? (noticeDisplayInfo?.explanation?.(t) ?? shownNotice.detail)
      : null;
  const loadingNotice =
    state === "streaming" && modelLoadSlow && phase !== "working" && !hasText;
  const keepLiveOpen =
    Boolean(noticeDetail) ||
    (state === "streaming" &&
      phase !== "working" &&
      (modelLoadSlow || loadNoticeShown));

  useCardShapeReporter({
    isVisible,
    glassActive: theme.glass,
    state,
    streamText,
    phase,
    keepLiveOpen,
    showRevision,
  });

  if (!isVisible && !shownNotice) return null;

  return (
    <OverlayCard
      state={state}
      captureReady={captureReady}
      levels={levels}
      streamText={streamText}
      phase={phase}
      workKind={workKind}
      elapsed={elapsed}
      position={position}
      showWaveform={theme.showWaveform}
      showCancel={theme.showCancel}
      waveformStyle={drawnWaveformStyle(theme.waveformStyle, canvasUnavailable)}
      levelsRef={smoothedLevelsRef}
      themeRevision={themeRevision}
      onCanvasUnavailable={reportCanvasUnavailable}
      session={session}
      direction={direction}
      onCancel={() => commands.cancelOperation()}
      visible={isVisible}
      keepLiveOpen={keepLiveOpen}
      modelLoading={modelLoading}
      loadingNotice={loadingNotice}
      notice={
        shownNotice && noticeDisplayInfo
          ? {
              title: t(noticeDisplayInfo.title),
              level: shownNotice.level,
              detail: noticeDetail,
              dismiss: () => commands.dismissOverlayNotice(),
            }
          : undefined
      }
    />
  );
};

export default RecordingOverlay;
