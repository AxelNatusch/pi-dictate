/**
 * dictate — minimal voice dictation for pi.
 *
 * Press the configured toggle shortcut (default alt+m) to start/stop.
 * Press alt+n to cancel and discard the in-flight transcript.
 *
 * Focus-aware: toggle/cancel keys are intercepted at the TUI input layer (before any
 * focused component), so dictation works inside ANY dialog — quiz popups,
 * ask_user_question, ctx.ui.editor()/input() — not just the main chat editor.
 *
 * Start rule: dictation only begins if some text-capable component is
 * focused; otherwise an ephemeral notification explains why nothing happened.
 * Opaque dialogs (quiz/ask selects) count as text-capable, but their internal
 * focus is invisible to us — Tab into the note/Other field first so the text
 * lands there.
 *
 * Stop rule: the delivery target is resolved fresh at stop time and the
 * transcript goes to whatever is focused THEN (editor-like components get a
 * direct setText append; opaque components get synthetic keystrokes). If
 * nothing text-capable is focused at stop, the transcript is copied to the
 * clipboard and a notification says so — a finished dictation is never lost.
 *
 * Requires:
 *   - SoX installed (provides the `rec` command)
 *   - DEEPGRAM_API_KEY environment variable set
 *
 * Streaming model: audio is sent to Deepgram while you talk; the server
 * transcribes in real time and emits per-utterance "final" results. We
 * collect those finals and inject the concatenated text on stop. No
 * partials are shown in the editor (cosmetic-only), so quality is good
 * and the editor never shows revisable text.
 */

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { audioMeter, buildListenUrl, defaults, DEFAULT_TOGGLE_SHORTCUT, EXTENSION_VERSION, loadSettings, recorderArgs, safeText, shortcutInfo, type Settings, type Snapshot } from "./settings.js";
import { confirmCallback, settingsDialog } from "./settings-ui.js";
import { ambiguousShortcutInput, checkShortcut, refreshKeybindings, withKeybindings } from "./shortcuts.js";
import { infoText, observeResponse, recordingInfo, type RecordingInfo } from "./results.js";
import { Key, matchesKey, isKeyRelease, isKeyRepeat } from "@earendil-works/pi-tui";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { appendFileSync } from "node:fs";

// Optional forensic logging: run pi with DICTATE_DEBUG=1 to append timestamped
// lifecycle events (listener hits, toggles, ws open/error/close with their
// generation) to /tmp/dictate-debug.log.
const DEBUG = !!process.env.DICTATE_DEBUG;
const dbg = (msg: string) => {
  if (!DEBUG) return;
  try {
    appendFileSync("/tmp/dictate-debug.log", `${new Date().toISOString()} ${msg}\n`);
  } catch {}
};

type State = "idle" | "recording" | "stopping";

// ── Focus-aware delivery ──────────────────────────────────────────────────
// The TUI handle is captured once via a zero-height widget factory (the only
// extension-API surface that exposes it). With it we can:
//   1. Listen to ALL terminal input via tui.addInputListener — listeners run
//      before the focused component, so the toggle key works even while a custom
//      dialog has stolen focus from the main editor (extension shortcuts are
//      otherwise only matched by the main editor component).
//   2. Inspect tui.focusedComponent to decide where the transcript goes.
// `focusedComponent` is declared private in the typings but is a plain
// runtime property — a benign peek, easily patched if pi internals change.
interface EditorLike {
  getText(): string;
  setText(text: string): void;
}
type Target =
  | { kind: "editor"; editor: EditorLike }
  | { kind: "typable"; component: { handleInput(data: string): void } };

const asEditorLike = (value: any): EditorLike | null =>
  value && typeof value.getText === "function" && typeof value.setText === "function" ? value : null;

// Same braille frames pi-tui's Loader uses.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 80;

// Audio meter — a tiny rolling waveform rendered in the status row while recording.
// Tweakable knobs:
//   METER_CELLS       = how many bars wide
//   METER_TICK_MS     = how often bars shift left (smaller = snappier, more renders)
//   METER_FLOOR_DB    = level at which the bar is empty (more negative = more sensitive)
//   METER_CEILING_DB  = level at which the bar is full (less negative = needs louder to peg)
const METER_CELLS = 6;
const METER_TICK_MS = 60;
const PEAK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
// const PEAK_BLOCKS = ["⠀", "⣀", "⣄", "⣤", "⣦", "⣶", "⣷", "⣿"];
const METER_FLOOR_DB = -50;
const METER_CEILING_DB = -10;

/** Map a normalized RMS value to one of PEAK_BLOCKS by converting to dB and clamping into the visible range. */
function rmsToBlock(rms: number): string {
  if (rms <= 0) return PEAK_BLOCKS[0]!;
  const db = 20 * Math.log10(rms);
  const t = Math.max(0, Math.min(1, (db - METER_FLOOR_DB) / (METER_CEILING_DB - METER_FLOOR_DB)));
  const idx = Math.floor(t * (PEAK_BLOCKS.length - 1));
  return PEAK_BLOCKS[idx]!;
}

export default function (pi: ExtensionAPI) {
  let state: State = "idle";
  const configPath = join(getAgentDir(), "pi-dictate.json");
  let preferences: Snapshot = { settings: defaults(), toggleShortcut: DEFAULT_TOGGLE_SHORTCUT, raw: null };
  try { preferences = loadSettings(configPath); }
  catch { /* session_start reports config errors; editing/recording still fail closed. */ }
  // Freeze the raw-input key until /reload, including during an existing recording.
  const activeShortcut = preferences.toggleShortcut;
  let shortcutEnabled = false;
  let initialized = false;
  let settingsOpen = false;
  const settingsAbort = new AbortController();
  let preparing = false;
  let alive = true;
  let latestInfo: RecordingInfo | undefined;
  let rec: ChildProcessByStdio<null, Readable, Readable> | null = null;
  let ws: WebSocket | null = null;
  let finals: string[] = [];
  let activeCtx: ExtensionContext | null = null;
  let flushed = false;
  let cancelled = false;
  let stopTimeout: NodeJS.Timeout | null = null;
  let spinnerTimer: NodeJS.Timeout | null = null;
  let spinnerFrame = 0;
  // Session generation: incremented on every start and every cleanup. All
  // rec/ws event handlers capture the generation they belong to and no-op
  // when it's stale — otherwise a PREVIOUS session's socket erroring/closing
  // late (e.g. one we aborted mid-handshake) would run cleanup() and tear
  // down the CURRENT live session.
  let generation = 0;
  // Audio meter state. `meter` is a ring of recent RMS values, newest at
  // index METER_CELLS-1. `currentLevel` is the most recent RMS observed from
  // any audio chunk — the meter tick just samples it. Crucially we never reset
  // it: empty ticks re-render the last observed value, so the bars never drop
  // to silence just because no chunk happened to arrive in that 60ms window.
  let meterTimer: NodeJS.Timeout | null = null;
  let meter: number[] = new Array(METER_CELLS).fill(0);
  let currentLevel = 0;

  const setStatus = (msg: string | undefined) => {
    if (!activeCtx) return;
    activeCtx.ui.setStatus("dictate", msg);
  };

  const stopSpinner = () => {
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const stopMeter = () => {
    if (meterTimer) {
      clearInterval(meterTimer);
      meterTimer = null;
    }
  };

  /** Start the meter ticking. Each tick shifts the ring and samples currentLevel. */
  const startMeter = () => {
    stopMeter();
    meter = new Array(METER_CELLS).fill(0);
    currentLevel = 0;
    // Recording dot: a text glyph colored via the theme, not an emoji — emoji
    // presentation renders double-width in its own baked-in color and visually
    // shouts in the footer. `●` is the same dot pi's own docs use for
    // indicators; theme "error" gives the red. (If you ever want strictly
    // ASCII, swap the glyph for "O".)
    const render = () => {
      const dot = activeCtx?.ui.theme.fg("error", "●") ?? "●";
      setStatus(`${dot} ${meter.map(rmsToBlock).join("")} listening…`);
    };
    render();
    meterTimer = setInterval(() => {
      meter.shift();
      meter.push(currentLevel);
      render();
    }, METER_TICK_MS);
  };

  /** Animate the dictate status row with a braille spinner + suffix message. */
  const startSpinner = (suffix: string) => {
    stopSpinner();
    spinnerFrame = 0;
    setStatus(`${SPINNER_FRAMES[0]} ${suffix}`);
    spinnerTimer = setInterval(() => {
      spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
      setStatus(`${SPINNER_FRAMES[spinnerFrame]} ${suffix}`);
    }, SPINNER_INTERVAL_MS);
  };

  let tuiHandle: any = null;
  let removeInputListener: (() => void) | null = null;
  let lastCtx: ExtensionContext | null = null;

  /** Resolve where dictated text would go RIGHT NOW, based on keyboard focus. */
  const resolveTarget = (): Target | null => {
    const focused = tuiHandle?.focusedComponent;
    if (!focused) return null;
    // Editor-like focus: the main chat editor, custom editors, and the
    // ctx.ui.editor()/input() popups (their inner pi-tui Editor hangs off
    // `.editor`). These accept a guaranteed direct setText append.
    const editor = asEditorLike(focused) ?? asEditorLike(focused.editor);
    if (editor) return { kind: "editor", editor };
    // Opaque component with input handling (quiz/ask selects, selectors):
    // we can type into it, but whether the text lands depends on its
    // internal focus (e.g. the quiz note field must be Tab-focused).
    if (typeof focused.handleInput === "function") return { kind: "typable", component: focused };
    return null;
  };

  const flush = () => {
    if (flushed || !activeCtx) return;
    flushed = true;
    if (cancelled) return; // discard transcript on cancel
    const text = finals.join(" ").replace(/\s+/g, " ").trim();
    if (!text) return;

    // Legacy fallback: no TUI handle captured (non-TUI mode / older pi) —
    // append to the main chat editor exactly as before.
    if (!tuiHandle) {
      const current = activeCtx.ui.getEditorText() ?? "";
      const sep = current && !/\s$/.test(current) ? " " : "";
      activeCtx.ui.setEditorText(current + sep + text);
      return;
    }

    // Resolve the target NOW — focus may have changed while dictating.
    const target = resolveTarget();
    if (target?.kind === "editor") {
      const current = target.editor.getText() ?? "";
      const sep = current && !/\s$/.test(current) ? " " : "";
      target.editor.setText(current + sep + text);
      tuiHandle.requestRender?.();
      return;
    }
    if (target?.kind === "typable") {
      // Synthetic typing: the component routes the text wherever its
      // internal focus is. Text is plain printable words (whitespace
      // already normalized), so no keybindings/autocomplete can trigger.
      target.component.handleInput(text);
      tuiHandle.requestRender?.();
      return;
    }
    // Nothing to type into: don't throw the transcript away — stash it on
    // the clipboard and say so.
    try {
      const p = spawn("pbcopy", [], { stdio: ["pipe", "ignore", "ignore"] });
      p.stdin.end(text);
    } catch {}
    activeCtx.ui.notify("Dictation finished but no input field is focused — transcript copied to clipboard", "warning");
  };

  const cleanup = () => {
    generation++; // invalidate the dying session's event handlers
    dbg(`cleanup → gen ${generation}`);
    try { flush(); } catch { activeCtx?.ui.notify("Transcript delivery failed", "error"); }
    stopSpinner();
    stopMeter();
    if (stopTimeout) {
      clearTimeout(stopTimeout);
      stopTimeout = null;
    }
    if (rec) {
      try {
        rec.kill("SIGTERM");
      } catch {}
      rec = null;
    }
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {}
      ws = null;
    }
    finals = [];
    state = "idle";
    setStatus(undefined);
    activeCtx = null;
    flushed = false;
    cancelled = false;
  };

  const startDictation = (ctx: ExtensionContext, settings: Settings, url: string) => {
    const apiKey = process.env.DEEPGRAM_API_KEY;
    if (!apiKey) {
      ctx.ui.notify("DEEPGRAM_API_KEY not set in environment", "error");
      return;
    }

    latestInfo = recordingInfo(settings);
    const thisInfo = latestInfo;
    const measureAudio = audioMeter(settings.encoding!);
    activeCtx = ctx;
    finals = [];
    flushed = false;
    cancelled = false;
    state = "recording";
    const myGeneration = ++generation;
    dbg(`start (gen ${myGeneration})`);
    startMeter();

    // Query and recorder are built from the same validated, per-recording snapshot.
    let proc: ChildProcessByStdio<null, Readable, Readable>;
    try {
      proc = spawn("rec", recorderArgs(settings), { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      ctx.ui.notify("Failed to spawn rec; install SoX using your OS package manager", "error");
      cleanup();
      return;
    }
    rec = proc;
    proc.stderr.resume(); // Drain diagnostics without logging potentially sensitive device output.

    proc.on("error", () => {
      if (myGeneration !== generation) return;
      ctx.ui.notify("rec error; verify SoX installation and audio device support", "error");
      cleanup();
    });

    proc.on("exit", (code) => {
      if (myGeneration !== generation) return; // stale recorder — a newer/ended session owns state
      // Natural exit on SIGTERM during stopDictation is fine. Anything else
      // mid-recording is a problem.
      if (state === "recording") {
        if (activeCtx) {
          activeCtx.ui.notify(`rec exited unexpectedly (code ${code})`, "warning");
        }
        cleanup();
      }
    });

    // Open Deepgram WebSocket. Auth via subprotocol (portable across Node native
    // WebSocket and browsers): `new WebSocket(url, ["token", API_KEY])`.
    try {
      ws = new WebSocket(url, ["token", apiKey]);
    } catch (e: any) {
      ctx.ui.notify("Deepgram WebSocket failed to initialize", "error");
      cleanup();
      return;
    }

    ws.addEventListener("open", () => {
      if (myGeneration !== generation) {
        dbg(`ws open (stale gen ${myGeneration}, current ${generation}) — ignored`);
        return;
      }
      dbg(`ws open (gen ${myGeneration})`);
      if (!rec || !ws) return;
      rec.stdout.on("data", (chunk: Buffer) => {
        // Track loudness for the meter (just the latest chunk's RMS — the meter
        // tick samples this), then forward to Deepgram.
        if (myGeneration !== generation || state !== "recording") return;
        currentLevel = measureAudio(chunk);
        if (ws && ws.readyState === WebSocket.OPEN) {
          try { ws.send(chunk); } catch { cleanup(); }
        }
      });
    });

    ws.addEventListener("message", (ev) => {
      if (myGeneration !== generation) return;
      try {
        const msg = JSON.parse(ev.data as string);
        if (msg.type === "Error") {
          // Never echo provider messages: they may contain terms, URLs or credentials.
          ctx.ui.notify("Deepgram rejected the stream. Check model/version access and settings; keyterms have a 500-provider-token total limit.", "error");
          cleanup();
          return;
        }
        const transcript = observeResponse(thisInfo, msg);
        if (transcript) finals.push(transcript);
      } catch {
        // ignore non-JSON frames
      }
    });

    ws.addEventListener("error", () => {
      if (myGeneration !== generation) {
        dbg(`ws error (stale gen ${myGeneration}, current ${generation}) — ignored`);
        return;
      }
      dbg(`ws error (gen ${myGeneration})`);
      if (activeCtx) activeCtx.ui.notify("Deepgram WebSocket error", "error");
      cleanup();
    });

    ws.addEventListener("close", (ev) => {
      if (myGeneration !== generation) {
        dbg(`ws close (stale gen ${myGeneration}, current ${generation}, code ${ev.code}) — ignored`);
        return;
      }
      dbg(`ws close (gen ${myGeneration}, code ${ev.code})`);
      if (ev.code !== 1000) ctx.ui.notify(`Deepgram stream closed (code ${ev.code}). Check settings/access; keyterm budget is 500 provider tokens.`, "warning");
      // Server-initiated close (or our own close in cleanup): finalize.
      if (state === "recording" || state === "stopping") {
        cleanup();
      }
    });
  };

  /** Stop dictation, finalize transcript, append to editor. */
  const stopDictation = () => {
    if (state !== "recording") return;
    state = "stopping";
    stopMeter();
    startSpinner("finalizing…");

    // Stop the mic first so no more audio enqueues.
    if (rec) {
      try {
        rec.kill("SIGTERM");
      } catch {}
    }

    // Tell Deepgram we're done; it will flush remaining finals then close.
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "CloseStream" }));
      } catch {
        cleanup();
        return;
      }
      // Safety net: if Deepgram never closes the socket, force cleanup after 3s.
      stopTimeout = setTimeout(() => {
        if (state === "stopping") cleanup();
      }, 3000);
    } else {
      cleanup();
    }
  };

  /** Cancel dictation: discard any collected transcript and tear everything down immediately. */
  const cancelDictation = () => {
    if (preparing) generation++; // Invalidate a pending callback approval.
    if (state !== "recording" && state !== "stopping") return;
    cancelled = true;
    finals = [];
    // No need to wait for Deepgram to flush — we're throwing the result away.
    cleanup();
  };

  /** Toggle dictation, gated on there being somewhere for the text to go. */
  const toggleDictation = async (ctx: ExtensionContext) => {
    lastCtx = ctx;
    if (settingsOpen || preparing) {
      ctx.ui.notify("Close dictation settings/confirmation before starting dictation", "warning");
      return;
    }
    if (!shortcutEnabled) return;
    if (state === "recording") { stopDictation(); return; }
    if (state !== "idle" || !alive) return;
    if (tuiHandle && !resolveTarget()) {
      ctx.ui.notify("No input field is focused — dictation not started", "warning");
      return;
    }
    preparing = true;
    const before = generation;
    try {
      const snapshot = loadSettings(configPath);
      if (!process.env.DEEPGRAM_API_KEY) {
        ctx.ui.notify("DEEPGRAM_API_KEY not set in environment", "error");
        return;
      }
      if (snapshot.settings.callback && ctx.mode !== "tui") {
        ctx.ui.notify("Callback requires bounded TUI human confirmation", "error");
        return;
      }
      const approved = await confirmCallback(ctx, snapshot.settings);
      if (!approved || !alive || before !== generation) return;
      if (loadSettings(configPath).raw !== snapshot.raw) {
        ctx.ui.notify("Settings changed during confirmation; start again to review current preferences", "warning");
        return;
      }
      preferences = snapshot;
      startDictation(ctx, snapshot.settings, buildListenUrl(snapshot.settings, approved));
    } catch (e) {
      ctx.ui.notify(e instanceof Error ? safeText(e.message) : "Dictation settings could not be loaded", "error");
    } finally { preparing = false; }
  };

  pi.registerCommand("dictate-settings", {
    description: "Configure dictation: API next recording, toggle shortcut after /reload",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") { ctx.ui.notify("/dictate-settings requires TUI mode", "error"); return; }
      if (state !== "idle" || settingsOpen || preparing) {
        ctx.ui.notify("Stop/cancel dictation and close existing settings first", "warning"); return;
      }
      settingsOpen = true;
      try {
        const snapshot = loadSettings(configPath);
        preferences = snapshot;
        const saved = await settingsDialog(ctx, configPath, snapshot, () => alive, shortcutEnabled ? activeShortcut : undefined, settingsAbort.signal);
        if (alive) {
          preferences = saved;
          if (saved.raw !== snapshot.raw) ctx.ui.notify(`Settings saved. ${shortcutInfo(shortcutEnabled ? activeShortcut : undefined, saved.toggleShortcut)}`, "info");
        }
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? safeText(e.message) : "Settings failed; active settings unchanged", "error");
      } finally { settingsOpen = false; }
    },
  });
  pi.registerCommand("dictate-info", {
    description: "Show requested/served Deepgram model and safe recording metadata",
    handler: async (_args, ctx) => {
      try { preferences = loadSettings(configPath); }
      catch { ctx.ui.notify("Cannot load saved settings; showing last active preferences", "warning"); }
      ctx.ui.notify([
        `pi-dictate ${EXTENSION_VERSION}; API v1 /listen; Node native WebSocket; no Deepgram SDK.`,
        shortcutInfo(shortcutEnabled ? activeShortcut : undefined, preferences.toggleShortcut),
        `Next recording: model ${safeText(preferences.settings.model ?? "provider default (omitted)")}; version ${safeText(preferences.settings.version ?? "provider default (latest)")}.`,
        `State: ${state}.`, infoText(latestInfo),
      ].join("\n"), "info");
    },
  });

  // Global input listener: catches toggle/cancel before ANY focused component,
  // which is what makes dictation work inside dialogs. Registered once the
  // TUI handle is captured (see session_start below).
  const onGlobalInput = (data: string) => {
    // Settings owns input, including the current toggle being recorded/tested.
    if (settingsOpen || !shortcutEnabled || ambiguousShortcutInput(data)) return undefined;
    // Kitty flag-2 terminals send press + REPEAT + RELEASE events, and input
    // listeners run BEFORE the TUI's release filter (that filter only guards
    // dispatch to the focused component). matchesKey also ignores the Kitty
    // event type. Without this guard a single physical alt+m press toggles
    // TWICE: press starts dictation, release instantly stops it and closes
    // the WebSocket mid-handshake — which then surfaces as
    // "Deepgram WebSocket error" (and its stale error event can kill the NEXT
    // session). Filter to press events only.
    const toggle = matchesKey(data, activeShortcut), cancel = (state !== "idle" || preparing) && matchesKey(data, Key.alt("n"));
    if (!toggle && !cancel) return undefined;
    // Consume owned repeats too, without firing dictation.
    if (isKeyRelease(data) || isKeyRepeat(data)) return { consume: true };
    if (toggle) {
      dbg(`${activeShortcut} (data=${JSON.stringify(data)}) state=${state}`);
      if (lastCtx) void toggleDictation(lastCtx);
      return { consume: true };
    }
    if (cancel) {
      dbg(`alt+n (data=${JSON.stringify(data)}) state=${state}`);
      cancelDictation();
      return { consume: true };
    }
    return undefined;
  };

  pi.on("session_start", async (_event, ctx) => {
    if (initialized) return;
    initialized = true;
    lastCtx = ctx;
    alive = true;
    if (ctx.mode !== "tui") return; // No effective manager: no potentially hijacking fallback registration.
    try {
      preferences = loadSettings(configPath);
      await withKeybindings(ctx, kb => {
        // Pi 0.84.3/0.85.1 refresh their manager later on /reload.
        // Refresh here (read-only) before enabling raw shortcut handling.
        refreshKeybindings(kb, getAgentDir());
        checkShortcut(activeShortcut, kb);
        ctx.ui.setWidget("dictate-tui-handle", (tui: any) => {
          tuiHandle = tui;
          removeInputListener ??= tui.addInputListener(onGlobalInput);
          return { render: () => [], invalidate: () => {} };
        });
        if (!removeInputListener) throw new Error("No raw input listener: cannot safely filter ambiguous shortcut events");
      });
      if (!alive) return;
      shortcutEnabled = true;
      // No registerShortcut fallback: Pi consumes it before native actions even
      // if its handler does nothing, bypassing our raw-event ambiguity guard.
    } catch (e) {
      ctx.ui.notify(`Dictation shortcuts disabled: ${e instanceof Error ? e.message : "Cannot validate effective keybindings"}. Repair in /dictate-settings (or the invalid file), Save, then /reload.`, "warning");
      return;
    }
  });

  pi.on("session_shutdown", () => {
    alive = false;
    shortcutEnabled = false;
    settingsAbort.abort();
    generation++;
    if (state !== "idle") cleanup();
    removeInputListener?.();
    removeInputListener = null;
    tuiHandle = null;
  });
}
