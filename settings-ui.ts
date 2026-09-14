import { getSettingsListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Key, matchesKey, isKeyRelease, isKeyRepeat, SelectList, SettingsList, Text, truncateToWidth, type SettingItem, type SelectListTheme } from "@earendil-works/pi-tui";
import { MODEL_LANGUAGES } from "./models.js";
import { checkShortcut, receivedShortcut, SHORTCUT_WARNING, withKeybindings } from "./shortcuts.js";
import { AUDIO_ENCODINGS, AUDIO_UNAVAILABLE, BOOLEAN_KEYS, CUSTOM_UNAVAILABLE, defaults, ENCODINGS, languages, LIST_KEYS, REDACTIONS, safeText, saveSettings, shortcutInfo, TOGGLE_SHORTCUTS, validateCallback, type SettingKey, type Settings, type Snapshot, type ToggleShortcut } from "./settings.js";

function selectTheme(theme: ExtensionContext["ui"]["theme"]): SelectListTheme {
  return {
    selectedPrefix: text => theme.fg("accent", text),
    selectedText: text => theme.fg("accent", text),
    description: text => theme.fg("muted", text),
    scrollInfo: text => theme.fg("dim", text),
    noMatch: text => theme.fg("warning", text),
  };
}

/** Native scrolling selection, including a scrollable full-help view for long descriptions. */
export async function boundedSelect(ctx: ExtensionContext, title: string, options: string[], description = ""): Promise<string | undefined> {
  return ctx.ui.custom((tui, theme, _kb, done) => {
    let list: SelectList;
    let help = false;
    let selected = 0;
    return {
      render(width) {
        const budget = Math.max(4, tui.terminal.rows - 6);
        const header = [truncateToWidth(title, width)];
        if (!help && description) header.push(...new Text(description, 0, 0).render(width).slice(0, Math.min(4, budget - 4)));
        const entries = help ? new Text(description, 0, 0).render(Math.max(1, width - 4)) : options;
        list = new SelectList(entries.map((label, i) => ({ value: String(i), label })), Math.max(1, budget - header.length - 2), selectTheme(theme));
        list.setSelectedIndex(selected);
        list.onSelectionChange = item => { selected = Number(item.value); };
        list.onSelect = item => {
          if (help) { help = false; selected = 0; }
          else done(options[Number(item.value)]);
        };
        list.onCancel = () => {
          if (help) { help = false; selected = 0; }
          else done(undefined);
        };
        return [...header, ...list.render(width), truncateToWidth(help ? "↑↓ scroll help • Enter/Esc back" : "↑↓ navigate • Enter select • Esc back • ? full help", width)];
      },
      invalidate() { list?.invalidate(); },
      handleInput(data) {
        if (data === "?" && description) { help = !help; selected = 0; }
        else list?.handleInput(data);
        tui.requestRender();
      },
    };
  });
}

/** Origin and method cannot scroll away from consent. Full URL inspection never grants approval. */
export async function confirmCallback(ctx: ExtensionContext, settings: Settings): Promise<boolean> {
  if (!settings.callback) return true;
  if (ctx.mode !== "tui") return false;
  const url = validateCallback(settings.callback);
  const method = url.protocol.startsWith("ws") ? "WebSocket text" : settings.callback_method ?? "POST (provider default)";
  return ctx.ui.custom((tui, theme, _kb, done) => {
    let inspecting = false;
    let selected = 0;
    let list: SelectList;
    let consentVisible = false;
    return {
      render(width) {
        const budget = Math.max(4, tui.terminal.rows - 6);
        const header = new Text(inspecting ? "Complete callback URL (inspection only)" :
          `External transcript destination\nOrigin: ${url.origin}\nMethod: ${method}\n${["http:", "ws:"].includes(url.protocol) ? "WARNING: unencrypted transport. " : ""}Local text delivery may be unavailable.`, 0, 0).render(width);
        // Never offer consent if the complete origin and method cannot fit beside the controls.
        consentVisible = !inspecting && header.length + 4 <= budget;
        if (!inspecting && !consentVisible) {
          return [truncateToWidth("Resize terminal to inspect destination; Esc denies", width), ...header.slice(0, budget - 1)];
        }
        const entries = inspecting ? new Text(url.href, 0, 0).render(Math.max(1, width - 4)) : ["Deny", "Inspect complete URL", "Approve this recording"];
        list = new SelectList(entries.map((label, i) => ({ value: String(i), label })), Math.max(1, budget - header.length - 2), selectTheme(theme));
        list.setSelectedIndex(selected);
        list.onSelectionChange = item => { selected = Number(item.value); };
        list.onSelect = item => {
          if (inspecting) { inspecting = false; selected = 0; }
          else if (item.value === "1") { inspecting = true; selected = 0; }
          else done(item.value === "2" && consentVisible);
        };
        list.onCancel = () => {
          if (inspecting) { inspecting = false; selected = 0; }
          else done(false);
        };
        return [...header, ...list.render(width), truncateToWidth(inspecting ? "↑↓ scroll complete URL • Enter/Esc back (no approval)" : "Enter selects • Esc denies • Approval is not saved", width)];
      },
      invalidate() { list?.invalidate(); },
      handleInput(data) {
        if (!inspecting && !consentVisible) {
          if (matchesKey(data, Key.escape)) done(false);
        } else list?.handleInput(data);
        tui.requestRender();
      },
    };
  });
}

/** Raw listener precedes Pi's own shortcuts; explicit repeat/release events never approve. */
export async function recordShortcut(ctx: ExtensionContext, isCurrent: () => boolean, preset?: ToggleShortcut, signal?: AbortSignal): Promise<ToggleShortcut | undefined> {
  let removeListener: (() => void) | undefined;
  let removeAbortListener: (() => void) | undefined;
  try {
    return await ctx.ui.custom<ToggleShortcut | undefined>((tui, _theme, kb, done) => {
      let candidate: ToggleShortcut | undefined;
      let message = preset ? `Press ${preset} to capture it.` : "Press a single shortcut chord to capture it.";
      let visible = false;
      let closed = false;
      const close = (key?: ToggleShortcut) => { closed = true; removeListener?.(); done(key); };
      const handleInput = (data: string) => {
        if (closed) return;
        if (!isCurrent()) { close(); return; }
        if (isKeyRelease(data) || isKeyRepeat(data)) return;
        if (matchesKey(data, Key.escape)) { close(); return; }
        if (!visible) return; // Never approve controls hidden by a small terminal.
        try {
          const received = receivedShortcut(data, kb);
          if (!received) return;
          if (preset && !matchesKey(data, preset)) throw new Error(`Expected ${preset}; received ${received}. Try again or Esc cancels.`);
          if (candidate) {
            if (received !== candidate || !matchesKey(data, candidate)) throw new Error(`TEST failed: expected ${candidate}; received ${received}. Tap the same chord or Esc cancels.`);
            close(candidate);
          } else {
            candidate = received;
            message = `Received: ${received}. Release, then press ${received} again to TEST and approve draft (no dictation).`;
            visible = false; // Second press only after its instructions have been rendered.
          }
        } catch (e) { message = e instanceof Error ? e.message : "Unsupported shortcut"; }
        tui.requestRender();
      };
      removeListener = tui.addInputListener(data => { handleInput(data); return { consume: true }; });
      const abort = () => close();
      signal?.addEventListener("abort", abort, { once: true });
      removeAbortListener = () => signal?.removeEventListener("abort", abort);
      if (signal?.aborted) close();
      return {
        wantsKeyRelease: true,
        render(width) {
          const lines = new Text(`Record shortcut — Esc cancels\n${message}\n${SHORTCUT_WARNING}\nOnly a tested chord becomes draft. Save then /reload applies it.`, 0, 0).render(width);
          visible = lines.length <= Math.max(1, tui.terminal.rows - 6);
          return visible ? lines : [truncateToWidth("Resize terminal; Esc cancels shortcut capture", width)];
        },
        invalidate() {}, handleInput,
        dispose() { closed = true; removeListener?.(); },
      };
    });
  } finally { removeListener?.(); removeAbortListener?.(); }
}

const sections: Record<string, SettingKey[]> = {
  "Model & language": ["model", "language", "version"],
  "Terminology & search": ["keyterm", "keywords", "replace", "search"],
  "Formatting": ["smart_format", "punctuate", "numerals", "dictation", "profanity_filter", "filler_words", "measurements"],
  "Privacy": ["redact", "mip_opt_out"],
  "Segmentation & events": ["no_delay", "endpointing", "interim_results", "utterance_end_ms", "vad_events"],
  "Speaker & entity metadata": ["diarize", "diarize_model", "detect_entities"],
  "Audio capture": ["encoding", "sample_rate", "channels", "multichannel"],
  "Tracking & external callback": ["tag", "extra", "callback", "callback_method"],
};
const descriptions: Record<SettingKey, string> = {
  model: "Public v1 models. Provider default omits model (model guide: base-general). Custom Enterprise IDs unavailable without account discovery.",
  language: "Only documented languages for the selected model. Provider default: en. multi language coverage depends on model.",
  version: "Provider default: latest. Select latest or enter a documented build (e.g. 2021-03-17.0), UUID, or account-granted version name. Availability is provider-controlled.",
  keyterm: "Nova-3 only. Add separate plain terms/phrases, no weights or comma/semicolon lists. Provider limit: 500 tokens TOTAL; no local tokenizer, provider enforces. Prefer 20–50 terms. App ceiling: 200 entries/2048 characters each.",
  keywords: "Older models only; max 100. word or word:intensifier (default 1). Negative suppression is Base-only. Weights are exponential; start low.",
  replace: "find:replacement, or find alone to delete. Repeated parameters. Case matters; lowercase find also matches capitalization. App ceiling 200 (provider recommendation).",
  search: "Maximum 50 search terms. Metadata only: acoustic search hits counted in /dictate-info, never inserted or retained as snippets. No highlighted editor output.",
  smart_format: "Provider default: false. Formats available language features, including punctuation; English has broadest coverage. Can delay finals while entities complete.",
  no_delay: "Optional streaming override: finalize without waiting for entity completion. true can skip formatting, miss entities and reduce redaction accuracy; false/omitted preserves waiting. Does not stop capture.",
  filler_words: "Provider default: false. Preserve uh/um and documented filler words. English only, Nova/Nova-2/Nova-3 general models (not specialized variants).",
  measurements: "Provider default: false. English spoken measurement units become abbreviations (grams → g). Separate from smart_format.",
  punctuate: "Provider default: false. Adds punctuation/capitalization. Smart formatting and entity detection may also enable punctuation.",
  numerals: "Provider default: false. Converts written numbers to digits in documented languages. Nova-3 multi excludes Hindi/Japanese numeral formatting.",
  dictation: "Provider default: false. English spoken punctuation commands; requires explicit punctuate=true. Existing delivery normalizes whitespace (new line/paragraph are not preserved).",
  profanity_filter: "Provider default: false. Masks profanity in supported languages; not a privacy guarantee.",
  redact: "Provider default: false. Schema plus feature-guide modes; repeat to combine. pci/pii/phi and specific entities: English only. Numbers: documented streaming languages; multi falls back to English rules for unsupported languages. Not a privacy guarantee.",
  mip_opt_out: "Provider default: false. Opt out of Deepgram Model Improvement Program; may affect pricing. Does not prevent processing or callback delivery.",
  endpointing: "Provider default: 10 ms. Previous dictation preset: 300 ms. Nonnegative silence duration or false to disable. Determines server finals, never stops the microphone.",
  interim_results: "Provider default: false. Metadata only: interim message count in /dictate-info. Only final text enters editor. Required for utterance_end_ms.",
  utterance_end_ms: "Optional gap events: 1000–5000 ms, requires interim_results=true. Metadata only: events counted, do not auto-stop or insert text.",
  vad_events: "Provider default: false. Metadata only: SpeechStarted event count in /dictate-info, not recorder control.",
  diarize: "Deprecated; provider default false. Speaker metadata only (count in /dictate-info), no speaker labels inserted. Must OMIT when using diarize_model, even if false.",
  diarize_model: "Optional latest or v1 streaming diarizer. Speaker metadata only. Must omit deprecated diarize; v2 is batch-only and unavailable.",
  detect_entities: "Provider default: false. English Nova/Enhanced only. Final entity count in /dictate-info, no entity values retained. Provider also enables punctuation by default.",
  encoding: "Must match actual SoX bytes; no provider-default omission for raw capture. linear16 (default), linear32 float, alaw, mulaw. Other codecs listed with unavailable reason.",
  sample_rate: "Explicit actual SoX output rate, default 16000 Hz. App capture range 8000–192000 Hz (not a provider limit). Device/SoX support required.",
  channels: "Explicit actual SoX output channels, default 1. App range 1–32; device must supply channels. Extra channels may be duplicated by SoX, not independent speakers.",
  multichannel: "Provider default: false. Requires >=2 captured channels. Independent channel finals appended in arrival order, not timeline-sorted or labeled. Channel count in /dictate-info.",
  tag: "Provider usage tracking, not text output. Up to 128 characters per tag; provider limit 500 unique tags/day (not tracked locally). Do not put secrets here.",
  extra: "key:value metadata, repeated query parameters. Max 2048 characters/pair. Duplicate keys: last wins. /dictate-info counts returned keys only; never retains values. No secrets.",
  callback: "External transcript destination; HTTP(S) or WS(S), ports 80/443/8080/8443. No credentials/fragments. Requires human confirmation BEFORE EACH recording, including file-loaded URLs. Local delivery may be unavailable in callback mode.",
  callback_method: "Provider default: POST. v1 schema: POST/GET/PUT/DELETE; feature guide describes HTTP streaming POST. Provider behavior may vary. Requires HTTP(S) callback; omit for WS(S).",
};
const OMIT = "Provider default (omit)", EDIT = "Edit…";
function display(settings: Settings, key: SettingKey): string {
  const v = settings[key];
  return v === undefined ? OMIT : Array.isArray(v) ? `${v.length} entries` : key === "callback" ? "Configured (confirm each recording)" : safeText(String(v));
}
async function editList(ctx: ExtensionContext, key: SettingKey, current: string[], isCurrent: () => boolean): Promise<string[]> {
  const list = [...current];
  while (isCurrent()) {
    const labels = list.map((v, i) => `${i + 1}. ${safeText(v)}`);
    const choice = await boundedSelect(ctx, key, ["Done", "Add", "Clear all", ...labels], descriptions[key]);
    if (!isCurrent() || !choice || choice === "Done") return list;
    if (choice === "Clear all") { if (await ctx.ui.confirm("Clear list?", `Remove all ${key} entries from this draft?`)) list.length = 0; continue; }
    const i = labels.indexOf(choice);
    const action = i < 0 ? "Edit" : await boundedSelect(ctx, key, ["Edit", "Remove"]);
    if (!isCurrent()) return list;
    if (action === "Remove") { list.splice(i, 1); continue; }
    if (action !== "Edit") continue;
    const value = key === "redact" ? await boundedSelect(ctx, "Redaction mode", REDACTIONS, descriptions.redact) : await ctx.ui.editor(`${key}: one entry (Esc cancels)`, i < 0 ? "" : list[i]);
    if (value === undefined) continue;
    if (i < 0) list.push(value); else list[i] = value;
  }
  return list;
}
async function editField(ctx: ExtensionContext, draft: Settings, key: SettingKey, isCurrent: () => boolean): Promise<void> {
  if ((LIST_KEYS as readonly string[]).includes(key)) {
    Object.assign(draft, { [key]: await editList(ctx, key, (draft[key] as string[] | undefined) ?? [], isCurrent) });
    return;
  }
  let options: string[];
  switch (key) {
    case "model": options = [OMIT, ...Object.keys(MODEL_LANGUAGES), "custom — " + CUSTOM_UNAVAILABLE]; break;
    case "language": options = [OMIT, ...languages(draft.model)]; break;
    case "encoding": options = ENCODINGS.map(e => AUDIO_ENCODINGS.includes(e) ? e : `${e} — ${AUDIO_UNAVAILABLE}`); break;
    case "diarize_model": options = [OMIT, "latest", "v1"]; break;
    case "callback_method": options = [OMIT, "POST", "GET", "PUT", "DELETE"]; break;
    case "version": options = [OMIT, "latest", EDIT]; break;
    case "endpointing": options = [OMIT, "false", "10", "300", EDIT]; break;
    case "utterance_end_ms": options = [OMIT, "1000", "2000", "5000", EDIT]; break;
    case "sample_rate": options = ["8000", "16000", "24000", "44100", "48000", EDIT]; break;
    case "channels": options = ["1", "2", EDIT]; break;
    default: options = [OMIT, EDIT];
  }
  let value = await boundedSelect(ctx, key, options, descriptions[key]);
  if (!isCurrent() || value === undefined) return;
  if (value.includes("Unavailable:")) { ctx.ui.notify(value, "warning"); return; }
  if (value === OMIT) { delete draft[key]; return; }
  if (value === EDIT) value = await ctx.ui.editor(`${key} — ${descriptions[key]}`, String(draft[key] ?? ""));
  if (value === undefined) return;
  Object.assign(draft, { [key]: ["sample_rate", "channels", "endpointing", "utterance_end_ms"].includes(key) ? value === "false" ? false : /^\d+$/.test(value) ? Number(value) : NaN : value });
}
export async function settingsDialog(ctx: ExtensionContext, path: string, snapshot: Snapshot, isCurrent: () => boolean, activeShortcut: ToggleShortcut | undefined, signal?: AbortSignal): Promise<Snapshot> {
  let draft = structuredClone(snapshot.settings);
  let toggleShortcut = snapshot.toggleShortcut;
  while (isCurrent()) {
    const section = await boundedSelect(ctx, "Dictation settings — draft", ["Local preferences", ...Object.keys(sections), "Previous dictation preset", "Provider defaults preset", "Save", "Discard"], `API changes: next recording. Shortcut changes: Save then /reload. ${shortcutInfo(activeShortcut, snapshot.toggleShortcut)}`);
    if (!isCurrent() || !section || section === "Discard") return snapshot;
    if (section === "Local preferences") {
      const action = await boundedSelect(ctx, "Local preferences — not sent to Deepgram", [`Toggle shortcut: ${toggleShortcut} (draft)`, "Back"], shortcutInfo(activeShortcut, snapshot.toggleShortcut));
      if (!isCurrent()) return snapshot;
      if (action?.startsWith("Toggle shortcut:")) {
        const choice = await boundedSelect(ctx, "Toggle shortcut", ["Record shortcut", ...TOGGLE_SHORTCUTS], `Active: ${activeShortcut ?? "disabled"}; draft: ${toggleShortcut}. All choices require capture and a second press to TEST, then Save and /reload. ${SHORTCUT_WARNING}`);
        if (choice && isCurrent()) {
          const tested = await recordShortcut(ctx, isCurrent, choice === "Record shortcut" ? undefined : choice as ToggleShortcut, signal);
          if (tested && isCurrent()) toggleShortcut = tested;
        }
      }
      continue;
    }
    if (section.endsWith("preset")) {
      if (await ctx.ui.confirm("Replace draft Deepgram settings?", "Keeps local shortcut, explicit nova-3 and linear16/16000/1 audio. Clears lists and callback.")) draft = defaults(section.startsWith("Provider") ? "provider" : "dictation");
      continue;
    }
    if (section === "Save") {
      try {
        return await withKeybindings(ctx, kb => {
          if (!isCurrent()) return snapshot;
          checkShortcut(toggleShortcut, kb); // Current effective defaults + overrides, not a saved table.
          return saveSettings(path, draft, snapshot.raw, toggleShortcut);
        });
      }
      catch (e) { ctx.ui.notify(e instanceof Error ? safeText(e.message) : "Settings save failed; active settings unchanged", "error"); continue; }
    }
    let selected: string | undefined;
    while (isCurrent()) {
      const action = await ctx.ui.custom<{ key: SettingKey; value: string } | undefined>((tui, _theme, _kb, done) => {
        const items: SettingItem[] = sections[section]!.map(key => ({ id: key, label: key, description: descriptions[key], currentValue: display(draft, key), values: (BOOLEAN_KEYS as readonly string[]).includes(key) ? [OMIT, "true", "false"] : [EDIT] }));
        const list = new SettingsList(items, Math.min(items.length + 2, 10), getSettingsListTheme(), (key, value) => done({ key: key as SettingKey, value }), () => done(undefined));
        if (selected) list.selectItem(selected);
        const container = new Container();
        container.addChild(new Text(`${section} — Enter/Space change • Esc back (not saved)`, 1, 1));
        container.addChild(list);
        return { render: w => container.render(w), invalidate: () => container.invalidate(), handleInput: data => { list.handleInput(data); tui.requestRender(); } };
      });
      if (!isCurrent() || !action) break;
      selected = action.key;
      if (action.value === EDIT) await editField(ctx, draft, action.key, isCurrent);
      else if (action.value === OMIT) delete draft[action.key];
      else Object.assign(draft, { [action.key]: action.value === "true" });
    }
  }
  return snapshot;
}
