import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import * as childProcess from "node:child_process";
import { PassThrough } from "node:stream";
import { audioMeter, buildListenUrl, defaults, ENCODINGS, ENTITY_REDACTIONS, languages, loadSettings, recorderArgs, safeText, saveSettings, validateCallback, validateSettings, DEFAULT_TOGGLE_SHORTCUT, TOGGLE_SHORTCUTS, type Settings, type ToggleShortcut } from "./settings.js";
import { MODEL_LANGUAGES } from "./models.js";
import { infoText, observeResponse, recordingInfo } from "./results.js";
import { matchesKey, isKeyRelease, setKittyProtocolActive } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
// Test the installed native manager, not a guessed defaults fixture (public export is type-only).
const { KeybindingsManager } = await import(new URL("./core/keybindings.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href) as typeof import("./node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js");
import { ambiguousShortcutInput, canonicalShortcut, checkShortcut, receivedShortcut, refreshKeybindings, shortcutConflicts } from "./shortcuts.js";

const temp = () => mkdtempSync(join(tmpdir(), "pi-dictate-test-"));
test("settings defaults, omissions, all documented model/language pairs, repeated query parameters", () => {
  const s = defaults();
  assert.deepEqual(s, { model: "nova-3", encoding: "linear16", sample_rate: 16000, channels: 1 });
  const previous = defaults("dictation");
  assert.equal(previous.endpointing, 300); assert.equal(previous.smart_format, true); assert.equal(previous.punctuate, true);
  const provider = new URL(buildListenUrl(defaults("provider")));
  for (const key of ["language", "version", "endpointing", "smart_format", "punctuate", "interim_results"]) assert.equal(provider.searchParams.has(key), false);
  assert.equal(provider.searchParams.get("encoding"), "linear16");
  for (const [model, langs] of Object.entries(MODEL_LANGUAGES)) for (const language of langs) validateSettings({ ...s, model, language });
  assert(languages("nova-3").includes("ar-QA")); assert(languages("nova-2").includes("zh-Hant"));
  assert(languages("enhanced").includes("taq")); assert(!languages("nova-3-medical").includes("de"));
  const url = new URL(buildListenUrl({ ...s, keyterm: ["Zech & Sons", "OneLake"], replace: ["a:b", "remove"], extra: ["x:1", "x:2"], tag: ["a", "b"], search: ["one", "two"], redact: ["pci", "ssn"] }));
  assert.deepEqual(url.searchParams.getAll("keyterm"), ["Zech & Sons", "OneLake"]);
  for (const k of ["replace", "extra", "tag", "search", "redact"]) assert.equal(url.searchParams.getAll(k).length, 2);
  assert.equal(url.searchParams.has("Sons"), false);
  const omittedModel = defaults("provider"); delete omittedModel.model;
  assert.equal(new URL(buildListenUrl(omittedModel)).searchParams.has("model"), false);
  // No pretend tokenization/500-byte ceiling: provider owns its 500-token budget.
  validateSettings({ ...s, keyterm: ["long term ".repeat(70).trim()] });
});

test("untrusted JSON values and feature compatibility fail closed", () => {
  for (const input of [null, [], "bad", { ...defaults(), token: "not-allowed" }, { ...defaults(), smart_format: "true" }, { ...defaults(), keyterm: [""] }, { ...defaults(), keyterm: ["word:2"] }, { ...defaults(), keyterm: ["one,two"] }, { ...defaults(), tag: ["x".repeat(129)] }, { ...defaults(), extra: ["no-colon"] }, { ...defaults(), replace: [":x"] }, { ...defaults(), language: "de", model: "nova-3-medical" }, { ...defaults(), version: "latest\u001b" }, { ...defaults(), callbackApproved: true }, JSON.parse('{"__proto__":{}}')]) assert.throws(() => validateSettings(input));
  const invalid: Settings[] = [
    { keywords: ["term:1"] }, { model: "nova-2", keyterm: ["x"] }, { model: "nova-2", keywords: ["x:-1"] },
    { dictation: true, language: "de" }, { dictation: true, punctuate: false }, { detect_entities: true, model: "base" },
    { numerals: true, language: "ja" }, { redact: ["pci"], language: "de" }, { redact: ["numbers"], language: "ja" },
    { diarize: false, diarize_model: "v1" }, { diarize_model: "v2" }, { utterance_end_ms: 1000 },
    { utterance_end_ms: 999, interim_results: true }, { utterance_end_ms: 5001, interim_results: true },
    { channels: 1, multichannel: true }, { sample_rate: 1 }, { channels: 33 }, { endpointing: -1 },
    { callback_method: "GET" }, { model: "custom" }, { model: "flux-general-en" }, { model: "whisper" },
  ];
  for (const change of invalid) assert.throws(() => validateSettings({ ...defaults(), ...change }), JSON.stringify(change));
  validateSettings({ ...defaults(), model: "base", keywords: ["x:-0.5"] });
  validateSettings({ ...defaults(), utterance_end_ms: 1000, interim_results: true, endpointing: false });
  assert.equal(safeText("\u001b\nhello\u202E\u009b"), "hello");
});

test("feature-guide streaming booleans, entity redaction inventory and search limit", () => {
  for (const key of ["no_delay", "filler_words", "measurements"] as const) {
    for (const value of [true, false]) {
      const settings = { ...defaults(), [key]: value };
      assert.equal(new URL(buildListenUrl(settings)).searchParams.get(key), String(value));
      const dir = temp();
      try {
        const path = join(dir, "config.json");
        saveSettings(path, settings, null, DEFAULT_TOGGLE_SHORTCUT);
        assert.equal(loadSettings(path).settings[key], value);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    assert.equal(new URL(buildListenUrl(defaults())).searchParams.has(key), false);
  }
  for (const model of ["nova", "nova-general", "nova-2", "nova-2-general", "nova-3", "nova-3-general"]) {
    validateSettings({ ...defaults(), model, language: "en-US", filler_words: true });
  }
  for (const model of ["base", "enhanced", "nova-phonecall", "nova-2-meeting", "nova-3-medical"]) {
    assert.throws(() => validateSettings({ ...defaults(), model, filler_words: true }), /filler_words/);
  }
  assert.throws(() => validateSettings({ ...defaults(), language: "de", filler_words: true }), /English/);
  assert.throws(() => validateSettings({ ...defaults(), language: "multi", measurements: true }), /English/);
  validateSettings({ ...defaults(), language: "de", no_delay: true });
  for (const mode of ["pii", "phi", "pin", "expiration", ...ENTITY_REDACTIONS]) {
    validateSettings({ ...defaults(), redact: [mode] });
    assert.throws(() => validateSettings({ ...defaults(), language: "de", redact: [mode] }), /English/);
  }
  const redacted = new URL(buildListenUrl({ ...defaults(), redact: ["pii", "phi", "email_address", "blood_type"] }));
  assert.deepEqual(redacted.searchParams.getAll("redact"), ["pii", "phi", "email_address", "blood_type"]);
  assert.throws(() => validateSettings({ ...defaults(), redact: ["invented_entity"] }));
  const search = Array.from({ length: 50 }, (_, i) => `term${i}`);
  assert.equal(new URL(buildListenUrl({ ...defaults(), search })).searchParams.getAll("search").length, 50);
  assert.throws(() => validateSettings({ ...defaults(), search: [...search, "term51"] }), /maximum 50/);
});

test("strict callbacks require per-recording explicit approval, with no requests", async () => {
  for (const url of ["https://example.com/a", "http://example.com:8080/a", "wss://example.com:8443/a", "ws://example.com/a"]) validateCallback(url);
  for (const url of ["javascript:alert(1)", "file:///tmp/a", "/relative", "https://user:pass@example.com", "https://example.com/#frag", "https://example.com:1234", "https://example.com/\n", "https://example.com/%0a", "https://example.com\\bad", "https:example.com", "https://exa mple.com"]) assert.throws(() => validateCallback(url));
  const settings = { ...defaults(), callback: "https://example.com/transcripts" };
  assert.throws(() => buildListenUrl(settings), /confirmation/);

  assert.equal(new URL(buildListenUrl(settings, true)).searchParams.get("callback"), settings.callback);
  assert.throws(() => validateSettings({ ...settings, callback: "wss://example.com", callback_method: "POST" }));
});

test("atomic private persistence: missing, malformed, stale writers, lock, symlink, I/O failure", () => {
  const dir = temp(), path = join(dir, "pi-dictate.json");
  try {
    const first = loadSettings(path); assert.equal(first.raw, null); assert.deepEqual(first.settings, defaults());
    assert.equal(new URL(buildListenUrl(first.settings)).searchParams.size, 4);
    const saved = saveSettings(path, defaults("provider"), first.raw, first.toggleShortcut);
    assert.deepEqual(loadSettings(path), saved); assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(() => saveSettings(path, defaults(), first.raw, first.toggleShortcut), /another instance/);
    assert.deepEqual(loadSettings(path), saved);
    writeFileSync(path + ".lock", "");
    assert.throws(() => saveSettings(path, defaults(), saved.raw, saved.toggleShortcut), /busy/); rmSync(path + ".lock");
    writeFileSync(path, "{broken"); assert.throws(() => loadSettings(path), /Malformed/); assert.equal(readFileSync(path, "utf8"), "{broken");
    writeFileSync(path, JSON.stringify({ schemaVersion: 2, settings: defaults() })); assert.throws(() => loadSettings(path), /schema/);
    rmSync(path); symlinkSync(join(dir, "target"), path); assert.throws(() => loadSettings(path), /symlinks/); assert.equal(existsSync(join(dir, "target")), false);
    rmSync(path); writeFileSync(path, "x".repeat(65537)); assert.throws(() => loadSettings(path), /64 KiB/);
    const blocker = join(dir, "file"); writeFileSync(blocker, "x"); assert.throws(() => saveSettings(join(blocker, "config"), defaults(), null, DEFAULT_TOGGLE_SHORTCUT));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("local toggle shortcut: legacy v1 default, native validation, persistence and no API leakage", () => {
  const dir = temp(), path = join(dir, "pi-dictate.json");
  const settings = { ...defaults(), language: "de", keyterm: ["OneLake"], tag: ["keep-me"] };
  const legacy = JSON.stringify({ schemaVersion: 1, settings });
  try {
    assert.equal(loadSettings(path).toggleShortcut, "alt+m");
    writeFileSync(path, legacy);
    let snapshot = loadSettings(path);
    assert.equal(snapshot.toggleShortcut, "alt+m");
    assert.equal(readFileSync(path, "utf8"), legacy); // No eager migration.
    for (const shortcut of TOGGLE_SHORTCUTS) {
      const letter = shortcut.at(-1)!, code = letter.charCodeAt(0);
      for (const data of [`\u001b${letter}`, `\u001b[${code};3u`, `\u001b[27;3;${code}~`, `\u001b[${code};3:2u`, `\u001b[${code};3:3u`]) {
        assert(matchesKey(data, shortcut));
        for (const other of TOGGLE_SHORTCUTS.filter(key => key !== shortcut)) assert(!matchesKey(data, other));
      }
      snapshot = saveSettings(path, snapshot.settings, snapshot.raw, shortcut);
      assert.deepEqual(loadSettings(path), snapshot);
      assert.deepEqual(snapshot.settings, settings);
      assert.equal(buildListenUrl(snapshot.settings), buildListenUrl(settings));
      assert.equal(JSON.parse(snapshot.raw!).schemaVersion, 1);
      assert.equal(Object.hasOwn(JSON.parse(snapshot.raw!).settings, "toggleShortcut"), false);
    }
    const beforeChange = snapshot;
    snapshot = saveSettings(path, settings, snapshot.raw, "alt+r");
    assert.throws(() => saveSettings(path, settings, beforeChange.raw, "alt+s"), /another instance/);
    assert.deepEqual(loadSettings(path), snapshot);
    assert.throws(() => buildListenUrl({ ...settings, toggleShortcut: "alt+s" } as Settings), /Unknown settings field/);
    for (const invalid of [null, false, 1, [], {}, "", "m", "enter", "ctrl+m", "alt+n", "alt+down", "alt+m\n", "ctrl+unknown"]) {
      const before = readFileSync(path, "utf8");
      assert.throws(() => saveSettings(path, settings, before, invalid as ToggleShortcut), /toggleShortcut/);
      assert.equal(readFileSync(path, "utf8"), before);
      writeFileSync(path, JSON.stringify({ schemaVersion: 1, settings, toggleShortcut: invalid }));
      assert.throws(() => loadSettings(path), /toggleShortcut/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("native shortcut canonicalization, effective overrides, aliases, unsafe input and protocols", () => {
  const kb = new KeybindingsManager();
  assert.equal(canonicalShortcut("CTRL+shift+M"), "shift+ctrl+m");
  assert.equal(receivedShortcut("\u001b[109;6u", kb), "shift+ctrl+m");
  assert.equal(receivedShortcut("\u001b[27;6;77~", kb), "shift+ctrl+m");
  assert.equal(receivedShortcut("\u001b[109;9u", kb), "super+m");
  assert.equal(receivedShortcut("\u001b[1;8D", kb), "shift+ctrl+alt+left");
  assert.equal(receivedShortcut("\u001b[17~", kb), "f6");
  for (const input of ["\r", "\t", "m", "M", "\u001b[109;5u", "\u001b[105;5u", "\u001b[13;6u", "\u001b[27;1u", "\u001b[1;3B", "\u001bn", "\u001b[49::110;3u", "\u001b[49::13;3u"]) {
    assert.throws(() => receivedShortcut(input, kb), /reserved|conflicts|Unsupported/);
  }
  for (const input of ["\u001b[17;2~", "\u001b[57369;2u", "\u001b[109;3:7u", "\u001b[109;17u", "\u001b[200~alt+m\u001b[201~", "two keys", "\u001b[mystery"]) {
    assert.throws(() => receivedShortcut(input, kb), /Unsupported|unsupported/);
  }
  for (const event of [2, 3]) assert.equal(receivedShortcut(`\u001b[109;6:${event}u`, kb), undefined);
  assert.throws(() => checkShortcut("alt+b", kb), /tui.editor.cursorWordLeft/);
  assert.throws(() => checkShortcut("ctrl+shift+d", kb), /Pi TUI debug/);
  assert(shortcutConflicts("ctrl+i", new KeybindingsManager()).some(id => id.startsWith("tui.input.tab")));
  assert(shortcutConflicts("ctrl+m", new KeybindingsManager()).some(id => id.startsWith("tui.input.submit")));
  kb.setUserBindings({ "tui.editor.cursorWordLeft": [], "app.tree.foldOrUp": [], "app.tools.expand": "ctrl+shift+m", "app.session.new": "ALT+R" as ToggleShortcut });
  assert.equal(checkShortcut("alt+b", kb), "alt+b"); // Removed defaults are not guessed back in.
  assert.throws(() => checkShortcut("shift+ctrl+m", kb), /app.tools.expand \(Toggle tool output\)/);
  assert.throws(() => checkShortcut("alt+r", kb), /app.session.new/);
  kb.setUserBindings({ "tui.input.tab": [], "tui.input.submit": [], "tui.select.confirm": [], "app.interrupt": [], "tui.select.cancel": [] });
  for (const key of ["ctrl+i", "ctrl+m", "esc", "return", "enter", "tab", "shift+m", "alt+down"]) assert.throws(() => checkShortcut(key, kb));
  kb.setUserBindings({ "app.session.new": "alt+n" });
  assert.throws(() => checkShortcut("alt+m", kb), /Cancel alt\+n conflicts/);
  try {
    setKittyProtocolActive(true);
    assert.throws(() => checkShortcut("alt+down", new KeybindingsManager()), /dictate.cancel/);
    assert.equal(receivedShortcut("\u001b[109;6u", new KeybindingsManager()), "shift+ctrl+m");
  } finally { setKittyProtocolActive(false); }
});

test("Kitty alternate identity cannot be lost between capture, Save and reload", () => {
  const raw = "\u001b[49::109;3u", kb = new KeybindingsManager();
  assert(matchesKey(raw, "alt+1")); assert(matchesKey(raw, "alt+m"));
  assert(ambiguousShortcutInput(raw));
  const oversized = `\u001b[${"0".repeat(128)}49::109;3u`;
  assert(matchesKey(oversized, "alt+m")); assert(ambiguousShortcutInput(oversized));
  assert.throws(() => receivedShortcut(raw, kb), /ambiguous/);
  kb.setUserBindings({ "app.tools.expand": "alt+m" });
  assert(kb.matches(raw, "app.tools.expand"));
  assert.throws(() => receivedShortcut(raw, kb), /ambiguous/);
  assert.throws(() => checkShortcut("alt+1", kb, raw), /ambiguous/);
  for (const data of ["\u001b[49:33:109;3u", "\u001b[49::109;3:1u", "\u001b[49::109;3:2u", "\u001b[49::109;3:3u"]) assert(ambiguousShortcutInput(data));
  // Native ignores conflicting physical-layout hints for authoritative Latin keys;
  // equal identities and base-only non-Latin fallback also remain supported.
  kb.setUserBindings({});
  for (const [data, expected] of [["\u001b[49::49;3u", "alt+1"], ["\u001b[109::49;3u", "alt+m"], ["\u001b[1084::109;3u", "alt+m"], ["\u001b[77:77:109;6u", "shift+ctrl+m"]] as const) {
    assert.equal(ambiguousShortcutInput(data), false);
    assert.equal(receivedShortcut(data, kb), expected);
  }
  assert.equal(canonicalShortcut("ctrl+shift+m"), canonicalShortcut("shift+ctrl+m"));
  const dir = temp(), path = join(dir, "config.json");
  try {
    const captured = receivedShortcut("\u001b[49::49;3u", kb)!;
    saveSettings(path, defaults(), null, captured);
    kb.setUserBindings({ "app.tools.expand": "alt+m" });
    assert.equal(checkShortcut(loadSettings(path).toggleShortcut, kb), "alt+1");
    assert.throws(() => receivedShortcut(raw, kb), /ambiguous/);
    kb.setUserBindings({ "app.tools.expand": "alt+1" });
    assert.throws(() => checkShortcut(loadSettings(path).toggleShortcut, kb), /app.tools.expand/);
    assert.equal(readFileSync(path, "utf8").includes("109"), false); // No raw-event persistence.
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("native read-only refresh uses current file, preserves overrides and rejects silent malformed fallback", () => {
  const dir = temp(), path = join(dir, "keybindings.json"), kb = KeybindingsManager.create(dir);
  assert.throws(() => refreshKeybindings({} as InstanceType<typeof KeybindingsManager>, dir), /unavailable/);
  try {
    const raw = JSON.stringify({ "app.tools.expand": "alt+r", "app.session.new": "super+k", "tui.editor.cursorWordLeft": [] });
    writeFileSync(path, raw);
    assert.equal(checkShortcut("alt+r", kb), "alt+r"); // Stale manager before /reload.
    refreshKeybindings(kb, dir);
    assert.throws(() => checkShortcut("alt+r", kb), /app.tools.expand/);
    assert.deepEqual(kb.getKeys("app.session.new"), ["super+k"]);
    assert.deepEqual(kb.getKeys("tui.editor.cursorWordLeft"), []);
    assert.equal(readFileSync(path, "utf8"), raw);
    for (const malformed of ["{broken", "[]", "null", '{"app.tools.expand":7}']) {
      writeFileSync(path, malformed);
      assert.throws(() => refreshKeybindings(kb, dir), /native keybindings/);
      assert.equal(readFileSync(path, "utf8"), malformed);
      assert.deepEqual(kb.getKeys("app.tools.expand"), ["alt+r"]); // Never install fallback defaults.
    }
    rmSync(path); refreshKeybindings(kb, dir);
    assert.equal(checkShortcut("alt+r", kb), "alt+r");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function testRecordShortcut() {
  const { recordShortcut } = await import("./settings-ui.js");
  const kb = new KeybindingsManager();
  let component: any, listener: ((data: string) => { consume: boolean }) | undefined, settled = false, current = true;
  const terminal = { rows: 24 };
  const ctx = { ui: { custom: (factory: Function) => new Promise(resolve => {
    component = factory({ terminal, requestRender() {}, addInputListener(fn: typeof listener) { listener = fn; return () => { listener = undefined; }; } }, {}, kb, (value: unknown) => { settled = true; resolve(value); });
  }) } } as unknown as ExtensionContext;
  const render = () => {
    const lines: string[] = component.render(80);
    assert(lines.length <= terminal.rows - 6);
    assert(lines.every(line => line.length <= 80));
    return lines.join("\n");
  };
  const press = (data: string) => { assert.deepEqual(listener?.(data), { consume: true }); };
  let pending = recordShortcut(ctx, () => current);
  assert.match(render(), /Other extensions/);
  for (const data of ["\u001b[109;6:2u", "\u001b[109;6:3u"]) press(data);
  assert.match(render(), /Press a single/);
  press("\u001b[109;6u"); assert.equal(settled, false);
  press("\u001b[109;6u"); assert.equal(settled, false); // Must display test instructions first.
  assert.match(render(), /Received: shift\+ctrl\+m/);
  for (const data of ["\u001b[109;6:2u", "\u001b[109;6:3u"]) press(data);
  assert.equal(settled, false);
  press("\u001b[114;6u"); assert.match(render(), /TEST failed/);
  press("\u001b[27;6;77~"); assert.equal(await pending, "shift+ctrl+m"); assert.equal(listener, undefined);

  settled = false; pending = recordShortcut(ctx, () => current); render();
  press("\u001b[49::109;3u"); assert.match(render(), /ambiguous/);
  assert.equal(settled, false);
  press("\u001b"); assert.equal(await pending, undefined); // Rejected capture makes no draft.
  settled = false; pending = recordShortcut(ctx, () => current); render();
  press("\u001b[49;3u"); assert.match(render(), /Received: alt\+1/);
  press("\u001b[49::109;3u"); assert.match(render(), /ambiguous/);
  assert.equal(settled, false); // A different ambiguous witness cannot pass TEST.
  press("\u001b[49::49;3u"); assert.equal(await pending, "alt+1");

  for (const preset of [undefined, "alt+r"] as const) {
    settled = false; pending = recordShortcut(ctx, () => current, preset); render();
    press("\u001br"); render();
    press("\u001b"); assert.equal(await pending, undefined); assert.equal(listener, undefined);
  }
  kb.setUserBindings({ "app.session.new": "alt+r" });
  pending = recordShortcut(ctx, () => current, "alt+r"); render();
  press("\u001br"); assert.match(render(), /app.session.new/);
  press("\u001b"); assert.equal(await pending, undefined);
  kb.setUserBindings({});
  pending = recordShortcut(ctx, () => current); render();
  for (const data of ["plain text", "\u001b[109;3:4u", "\u001bn"]) { press(data); assert.match(render(), /Unsupported|conflicts/); }
  press("\u001bm"); render(); terminal.rows = 8;
  assert.match(render(), /Resize/); press("\u001bm");
  terminal.rows = 24; render(); current = false; press("\u001bm");
  assert.equal(await pending, undefined); assert.equal(listener, undefined);
  const abort = new AbortController(); current = true;
  pending = recordShortcut(ctx, () => current, undefined, abort.signal); render();
  press("\u001bm"); render(); abort.abort();
  assert.equal(listener, undefined); // Shutdown removes the raw listener without another key press.
  assert.equal(await pending, undefined);
}

test("SoX raw audio contract and correctly aligned PCM/G.711 meter decoding", () => {
  for (const [encoding, bits, soxEncoding] of [["linear16", "16", "signed-integer"], ["linear32", "32", "floating-point"], ["alaw", "8", "a-law"], ["mulaw", "8", "mu-law"]]) {
    const settings = { ...defaults(), encoding, channels: 2, sample_rate: 48000, multichannel: true };
    const args = recorderArgs(settings), query = new URL(buildListenUrl(settings)).searchParams;
    for (const [flag, value] of [["-b", bits], ["-e", soxEncoding], ["-r", query.get("sample_rate")], ["-c", query.get("channels")], ["-t", "raw"]]) assert.equal(args[args.indexOf(flag!) + 1], value);
    assert(args.includes("-L")); assert.equal(query.get("encoding"), encoding);
  }
  for (const encoding of ENCODINGS.filter(e => !["linear16", "linear32", "alaw", "mulaw"].includes(e))) assert.throws(() => recorderArgs({ ...defaults(), encoding }), /Unavailable/);
  const pcm = Buffer.alloc(4); pcm.writeInt16LE(16384, 0); pcm.writeInt16LE(-16384, 2);
  assert.equal(audioMeter("linear16")(pcm), 0.5);
  const split = audioMeter("linear16"); assert.equal(split(pcm.subarray(0, 1)), 0); assert.equal(split(pcm.subarray(1)), 0.5);
  const float = Buffer.alloc(8); float.writeFloatLE(0.5); float.writeFloatLE(-0.5, 4);
  assert.equal(audioMeter("linear32")(float), 0.5);
  const splitFloat = audioMeter("linear32"); assert.equal(splitFloat(float.subarray(0, 3)), 0); assert.equal(splitFloat(float.subarray(3)), 0.5);
  assert.equal(audioMeter("mulaw")(Buffer.from([0xff, 0x7f])), 0);
  assert.equal(audioMeter("mulaw")(Buffer.from([0x80, 0x00])), 32124 / 32768);
  assert.equal(audioMeter("alaw")(Buffer.from([0xd5, 0x55])), 8 / 32768);
  assert.equal(audioMeter("alaw")(Buffer.from([0xaa, 0x2a])), 32256 / 32768);
});

test("Results.metadata attribution and metadata-only features never retain sensitive values", () => {
  const info = recordingInfo(defaults()); assert.match(infoText(info), /unknown until/);
  const msg = { type: "Results", is_final: true, metadata: { model_info: { name: "nova-3\u001b", version: "build\n" }, model_uuid: "uuid\u202e", extra: { secret: "secret-value" } }, channel_index: [0, 1], entities: [{ value: "secret-value" }], channel: { search: [{ hits: [{ snippet: "secret-value" }] }], alternatives: [{ transcript: "text", words: [{ speaker: 1 }] }] } };
  assert.equal(observeResponse(info, msg), "text");
  observeResponse(info, { ...msg, is_final: false });
  observeResponse(info, { type: "SpeechStarted" }); observeResponse(info, { type: "UtteranceEnd" });
  const display = infoText(info);
  assert.match(display, /version build \| UUID uuid/); assert.match(display, /1 interim, 1 utterance-end, 1 speech-start/);
  assert.match(display, /1 speakers; 1 channels; 1 entities; 1 search hits; 1 extra keys/);
  assert(!display.includes("secret-value")); assert(!/[\u001b\u202e]/.test(display));
  assert.match(infoText(recordingInfo({ ...defaults(), model: "nova-2" })), /unknown until/);
  const entities = [{ value: "discard this value" }];
  for (const shape of [
    { entities },
    { channel: { alternatives: [{ entities }] } },
    { entities, channel: { alternatives: [{ entities }] } },
  ]) {
    const counted = recordingInfo(defaults());
    observeResponse(counted, { type: "Results", is_final: true, ...shape });
    assert.equal(counted.entities, 1);
    observeResponse(counted, { type: "Results", is_final: false, ...shape });
    assert.equal(counted.entities, 1);
    assert(!infoText(counted).includes("discard this value"));
  }
});

// Mock process and native WebSocket boundaries: this test cannot record audio or contact Deepgram.
test("extension settings/recording locks, callback gate, delivery, reload, cancellation and stale metadata", async () => {
  const dir = temp(), path = join(dir, "pi-dictate.json");
  const priorKey = process.env.DEEPGRAM_API_KEY;
  process.env.DEEPGRAM_API_KEY = "offline-test-placeholder";
  const processes: any[] = [], sockets: FakeSocket[] = [];
  class FakeSocket {
    static OPEN = 1; static CONNECTING = 0;
    readyState = 0; handlers = new Map<string, ((event: any) => void)[]>(); sent: unknown[] = [];
    constructor(public url: string) { sockets.push(this); }
    addEventListener(name: string, cb: (event: any) => void) { this.handlers.set(name, [...(this.handlers.get(name) ?? []), cb]); }
    emit(name: string, event: any = {}) { for (const handler of this.handlers.get(name) ?? []) handler(event); }
    send(value: unknown) { this.sent.push(value); }
    close() { this.readyState = 3; }
    message(message: unknown) { this.emit("message", { data: JSON.stringify(message) }); }
  }
  const originalSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  mock.module("@earendil-works/pi-coding-agent", { namedExports: { getAgentDir: () => dir, getSettingsListTheme: () => ({ label: (s: string) => s, value: (s: string) => s, description: (s: string) => s, cursor: ">", hint: (s: string) => s }) } });
  mock.module("node:child_process", { namedExports: { ...childProcess, spawn: (command: string, args: string[]) => {
    assert.equal(command, "rec");
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kills: 0, args, kill() { this.kills++; } });
    processes.push(proc); return proc;
  } } });
  const events: Record<string, Function> = {}, commands: Record<string, any> = {}, shortcuts: Record<string, any> = {};
  const notices: string[] = []; let editor = "prefix";
  const nativeKeybindings = KeybindingsManager.create(dir);
  let captureListener: ((data: string) => { consume: boolean }) | undefined;
  let selection: (title: string, options: string[]) => Promise<string | undefined> = async () => "Discard";
  let confirmation: () => Promise<boolean> = async () => false;
  let customCalls = 0;
  let captureRaw = "\u001b[109;6u", nativeDispatches = 0;
  const ctx = { mode: "tui", hasUI: true, ui: {
    notify: (text: string) => notices.push(text), theme: { fg: (_: string, text: string) => text }, setStatus() {},
    setWidget: (_name: string, factory: Function) => factory(tui),
    getEditorText: () => editor, setEditorText: (s: string) => { editor = s; },
    select: () => { throw new Error("Unbounded select must not be used"); },
    confirm: () => confirmation(),
    custom: async (factory: Function) => new Promise((resolve, reject) => {
      let closed = false;
      const component = factory({ terminal: { rows: 24 }, requestRender() {}, addInputListener(listener: typeof captureListener) {
        captureListener = listener; return () => { captureListener = undefined; };
      } }, ctx.ui.theme, nativeKeybindings, (value: unknown) => { closed = true; resolve(value); });
      if (closed) return; // Immediately-closed effective-manager UI must not take focus.
      const render = () => {
        const lines: string[] = component.render(80);
        assert(lines.every(line => line.length <= 80));
        return lines;
      };
      const selectedLabel = () => render().find(line => line.startsWith("→ "))?.slice(2).trim();
      const selectLabel = (label: string | undefined) => {
        if (label === undefined) { component.handleInput("\u001b"); return; }
        for (let i = 0; i < 512; i++) {
          if (selectedLabel() === label) { component.handleInput("\r"); return; }
          component.handleInput("\u001b[B");
        }
        throw new Error(`Choice not found: ${label}`);
      };
      void (async () => {
        const lines = render();
        if (lines[0]?.startsWith("Record shortcut")) {
          const key = lines.join(" ").match(/Press (alt\+[a-z]) to capture/)?.[1];
          const raw = key ? `\u001b${key.at(-1)}` : captureRaw;
          const count = processes.length;
          assert.equal(inputListener?.(raw), undefined); // Owned toggle must reach capture.
          assert.deepEqual(captureListener?.(raw), { consume: true });
          render();
          assert.deepEqual(captureListener?.(raw), { consume: true });
          assert.equal(processes.length, count);
        } else if (lines[0]?.trim() === "") { // Native SettingsList section.
          component.handleInput(customCalls++ === 0 ? "\r" : "\u001b");
        } else if (lines[0]?.trim() === "External transcript destination") {
          selectLabel(await confirmation() ? "Approve this recording" : "Deny");
        } else {
          assert(lines.length <= 18);
          const options: string[] = [];
          const firstLabel = selectedLabel();
          do {
            options.push(selectedLabel()!);
            component.handleInput("\u001b[B");
          } while (selectedLabel() !== firstLabel && options.length < 512);
          selectLabel(await selection(lines[0]!, options));
        }
      })().catch(reject);
    }),
  } } as unknown as ExtensionContext;
  let inputListener: ((data: string) => { consume: boolean } | undefined) | undefined;
  const tui = { focusedComponent: { getText: () => editor, setText: (s: string) => { editor = s; } }, requestRender() {}, addInputListener: (listener: typeof inputListener) => {
    inputListener = listener;
    return () => { inputListener = undefined; };
  } };
  // Pi runs raw listeners first, filters releases, then dispatches editor shortcuts.
  const input = async (data: string) => {
    const result = inputListener?.(data);
    if (!result?.consume && !isKeyRelease(data)) {
      let handled = false;
      for (const [key, binding] of Object.entries(shortcuts)) if (matchesKey(data, key as ToggleShortcut)) {
        await binding.handler(ctx); handled = true; break;
      }
      if (!handled && nativeKeybindings.matches(data, "app.tools.expand")) nativeDispatches++;
    }
    await new Promise(resolve => setImmediate(resolve));
    return result;
  };
  try {
    const { default: extension } = await import("./index.js");
    const register = () => {
      for (const map of [events, commands, shortcuts]) for (const key of Object.keys(map)) delete map[key];
      extension({ on: (name: string, cb: Function) => { events[name] = cb; }, registerCommand: (name: string, cmd: any) => { commands[name] = cmd; }, registerShortcut: (key: string, binding: any) => { shortcuts[key] = binding; } } as unknown as ExtensionAPI);
    };
    register();
    await events.session_start!({}, ctx);
    assert.deepEqual(Object.keys(shortcuts), []); // Raw handling only; no swallowing editor fallback.
    assert.equal(await input("\u001bn"), undefined); // Idle Cancel preserves native Alt+Down.
    const toggle = () => input("\u001bm"), cancel = () => input("\u001bn");
    let finishSelection!: (v: string) => void;
    selection = async () => new Promise(resolve => { finishSelection = resolve; });
    const settingsOpen = commands["dictate-settings"].handler("", ctx);
    await toggle(); assert.equal(processes.length, 0); // Settings owns the key; no global action.
    finishSelection("Discard"); await settingsOpen;
    selection = async () => { throw new Error("mock dialog failure"); };
    await commands["dictate-settings"].handler("", ctx); // finally releases UI lock
    await toggle(); assert.equal(processes.length, 1);
    await commands["dictate-settings"].handler("", ctx); assert.match(notices.at(-1)!, /Stop\/cancel/);
    const first = sockets[0]!; first.readyState = 1; first.emit("open");
    processes[0].stdout.write(Buffer.from([0, 0])); assert.equal(first.sent.length, 1);
    first.message({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "hello" }] }, metadata: { model_info: { name: "nova-3", version: "v-first" }, model_uuid: "first-uuid" } });
    await toggle(); assert.match(String(first.sent.at(-1)), /CloseStream/);
    await commands["dictate-settings"].handler("", ctx); assert.match(notices.at(-1)!, /Stop\/cancel/);
    first.emit("close", { code: 1000 }); assert.equal(editor, "prefix hello");
    let snapshot = loadSettings(path); snapshot = saveSettings(path, { ...defaults(), model: "nova-2", sample_rate: 48000 }, snapshot.raw, snapshot.toggleShortcut);
    await toggle(); assert.equal(new URL(sockets[1]!.url).searchParams.get("sample_rate"), "48000");
    await commands["dictate-info"].handler("", ctx); assert.match(notices.at(-1)!, /unknown until a Results/); assert(!notices.at(-1)!.includes("v-first"));
    first.message({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "stale" }] }, metadata: { model_info: { version: "stale" } } });
    sockets[1]!.message({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "discard" }] } });
    await cancel(); assert.equal(editor, "prefix hello");
    await commands["dictate-info"].handler("", ctx); assert(!notices.at(-1)!.includes("stale"));
    snapshot = saveSettings(path, { ...defaults(), callback: "https://example.com/callback" }, snapshot.raw, snapshot.toggleShortcut);
    assert.equal(sockets.length, 2); // Saving a callback grants no approval and starts no connection.
    assert.equal(processes.length, 2);
    await toggle(); assert.equal(sockets.length, 2); // file-loaded callback denied
    confirmation = async () => {
      snapshot = saveSettings(path, { ...defaults(), callback: "https://example.com/changed" }, snapshot.raw, snapshot.toggleShortcut);
      return true;
    };
    await toggle(); assert.equal(sockets.length, 2); assert.match(notices.at(-1)!, /changed during confirmation/);
    confirmation = async () => true; await toggle(); assert.equal(sockets.length, 3); await cancel();
    let approve!: (v: boolean) => void;
    confirmation = async () => new Promise(resolve => { approve = resolve; });
    const pending = toggle(); await cancel(); approve(true); await pending;
    await new Promise(resolve => setImmediate(resolve)); // Drain the cancelled raw-input approval continuation.
    assert.equal(sockets.length, 3);
    // Native SettingsList edit followed by explicit Save; disable callback using preset first.
    let step = 0;
    confirmation = async () => true;
    selection = async () => ["Provider defaults preset", "Formatting", "Save"][step++];
    customCalls = 0;
    await commands["dictate-settings"].handler("", ctx);
    assert.equal(loadSettings(path).settings.smart_format, true); assert.equal(loadSettings(path).settings.callback, undefined);
    // Custom list uses native selectors/editor: add, edit, remove, add, save.
    const listActions = ["Terminology & search", "Add", "1. first", "Edit", "1. edited", "Remove", "Add", "Done", "Save"];
    selection = async (_title, options) => { const next = listActions.shift(); assert(next && options.includes(next)); return next; };
    const textEntries = ["first", "edited", "kept"];
    (ctx.ui as any).editor = async () => textEntries.shift();
    customCalls = 0;
    await commands["dictate-settings"].handler("", ctx);
    assert.deepEqual(loadSettings(path).settings.keyterm, ["kept"]);
    // A stale settings draft must not overwrite another instance, and the UI remains cancellable.
    const beforeConflict = loadSettings(path);
    let conflictStep = 0;
    selection = async () => {
      if (conflictStep++ === 0) { saveSettings(path, { ...defaults(), language: "de" }, beforeConflict.raw, beforeConflict.toggleShortcut); return "Save"; }
      return "Discard";
    };
    await commands["dictate-settings"].handler("", ctx);
    assert.equal(loadSettings(path).settings.language, "de");
    assert(notices.some(n => n.includes("another instance")));
    await toggle(); const last = sockets.at(-1)!;
    // Popup delivery target resolved at stop, not start.
    let popup = "note"; tui.focusedComponent = { getText: () => popup, setText: (s: string) => { popup = s; } };
    last.message({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "popup text" }] } });
    last.readyState = 1; await toggle(); last.emit("close", { code: 1000 }); assert.equal(popup, "note popup text");
    await toggle(); sockets.at(-1)!.message({ type: "Error", description: "sensitive transcript or key" });
    assert(!notices.some(n => n.includes("sensitive transcript or key")));
    await toggle(); processes.at(-1).emit("error", new Error("private device details"));
    assert(!notices.some(n => n.includes("private device details")));
    // Change shortcut through the real bounded UI; Save is pending until reload.
    const beforeShortcut = loadSettings(path);
    let choices = ["Local preferences", "Toggle shortcut: alt+m (draft)", "alt+m", "Local preferences", "Toggle shortcut: alt+m (draft)", "alt+r", "Save"];
    selection = async (_title, options) => { const choice = choices.shift(); assert(choice && options.includes(choice)); return choice; };
    await commands["dictate-settings"].handler("", ctx);
    assert.equal(choices.length, 0);
    assert.deepEqual(loadSettings(path).settings, beforeShortcut.settings);
    assert.equal(loadSettings(path).toggleShortcut, "alt+r");
    assert.match(notices.at(-1)!, /active alt\+m; requested alt\+r \(pending \/reload\)/);
    assert.equal(await input("\u001br"), undefined);
    assert.deepEqual(Object.keys(shortcuts), []);
    await toggle(); assert.equal(processes.at(-1).kills, 0); await cancel();

    // Discard, Esc and preset confirmation cannot reset the saved local preference.
    const savedShortcut = loadSettings(path);
    for (const exit of ["Discard", undefined]) {
      const draftChoices = ["Local preferences", "Toggle shortcut: alt+r (draft)", "alt+s", "Previous dictation preset", "Provider defaults preset", exit];
      selection = async (_title, options) => { const choice = draftChoices.shift(); assert(choice === undefined || options.includes(choice)); return choice; };
      await commands["dictate-settings"].handler("", ctx);
      assert.deepEqual(loadSettings(path), savedShortcut);
    }
    choices = ["Local preferences", "Toggle shortcut: alt+r (draft)", "alt+s", "Previous dictation preset", "Save"];
    selection = async (_title, options) => { const choice = choices.shift(); assert(choice && options.includes(choice)); return choice; };
    await commands["dictate-settings"].handler("", ctx);
    assert.equal(loadSettings(path).toggleShortcut, "alt+s");
    assert.equal(loadSettings(path).settings.endpointing, 300);
    choices = ["Local preferences", "Toggle shortcut: alt+s (draft)", "alt+r", "Provider defaults preset", "Save"];
    await commands["dictate-settings"].handler("", ctx);
    assert.equal(loadSettings(path).toggleShortcut, "alt+r");
    assert.deepEqual(loadSettings(path).settings, defaults());

    await events.session_shutdown!({}, ctx);
    assert.equal(inputListener, undefined);
    register(); await events.session_start!({ reason: "reload" }, ctx);
    assert.deepEqual(Object.keys(shortcuts), []);
    const count = processes.length;
    for (const data of ["\u001bm", "\r", "m", "\u001b[109;3:2u", "\u001b[109;3:3u"]) assert.equal(await input(data), undefined);
    assert.equal(processes.length, count); // Old key and unsafe aliases inactive.
    for (const data of ["\u001b[114;3:2u", "\u001b[114;3:3u"]) assert.deepEqual(await input(data), { consume: true });
    assert.equal(processes.length, count);
    await input("\u001b[114;3u"); // Kitty/CSI-u press starts once.
    assert.equal(processes.length, count + 1);
    const changed = sockets.at(-1)!, proc = processes.at(-1);
    changed.readyState = 1;
    for (const data of ["\u001b[114;3:2u", "\u001b[114;3:3u", "\u001b[110;3:2u", "\u001b[110;3:3u"]) assert.deepEqual(await input(data), { consume: true });
    assert.deepEqual(Object.keys(shortcuts), []); // No editor fallback can bypass the raw guard.
    assert.equal(proc.kills, 0);
    const duringRecording = loadSettings(path);
    saveSettings(path, duringRecording.settings, duringRecording.raw, "alt+s");
    await commands["dictate-info"].handler("", ctx);
    assert.match(notices.at(-1)!, /active alt\+r; requested alt\+s \(pending \/reload\)/);
    assert.equal(await input("\u001bs"), undefined); assert.equal(proc.kills, 0);
    changed.message({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "changed key" }] } });
    await input("\u001b[27;3;114~"); // modifyOtherKeys press stops with same active key.
    assert.equal(proc.kills, 1); assert.match(String(changed.sent.at(-1)), /CloseStream/);
    changed.emit("close", { code: 1000 }); assert.match(popup, /changed key$/);
    await input("\u001br"); await cancel(); assert(processes.at(-1).kills > 0);

    await events.session_shutdown!({}, ctx);
    register(); await events.session_start!({ reason: "reload" }, ctx);
    assert.deepEqual(Object.keys(shortcuts), []);
    assert.equal(await input("\u001br"), undefined);
    await input("\u001bs"); assert.equal(processes.at(-1).kills, 0);
    await input("\u001bs"); assert(processes.at(-1).kills > 0);
    await commands["dictate-info"].handler("", ctx);
    assert.match(notices.at(-1)!, /active alt\+s/); assert(!notices.at(-1)!.includes("pending /reload"));

    // No raw event data means no safe shortcut handling, even with native aliases unbound.
    await events.session_shutdown!({}, ctx);
    (ctx.ui as any).setWidget = () => {};
    for (const bindings of [{}, { "app.models.reorderDown": [] }]) {
      writeFileSync(join(dir, "keybindings.json"), JSON.stringify(bindings));
      register(); await events.session_start!({}, ctx);
      assert.deepEqual(Object.keys(shortcuts), []);
      assert.equal(inputListener, undefined);
      assert.match(notices.at(-1)!, /No raw input listener/);
      await events.session_shutdown!({}, ctx);
    }
    const current = loadSettings(path);
    saveSettings(path, current.settings, current.raw, "shift+ctrl+m");
    // /reload must refresh the stale effective manager before enabling raw handling.
    (ctx.ui as any).setWidget = (_name: string, factory: Function) => factory(tui);
    const kbPath = join(dir, "keybindings.json");
    writeFileSync(kbPath, JSON.stringify({ "app.tools.expand": "ctrl+shift+m", "app.session.new": "super+k" }));
    assert.equal(checkShortcut("shift+ctrl+m", nativeKeybindings), "shift+ctrl+m");
    register(); assert.deepEqual(Object.keys(shortcuts), []); // Factory cannot know safety.
    await events.session_start!({ reason: "reload" }, ctx);
    assert.deepEqual(Object.keys(shortcuts), []); assert.equal(inputListener, undefined);
    assert.match(notices.at(-1)!, /disabled.*app.tools.expand/);
    const disabledCount = processes.length;
    assert.equal(await input("\u001b[109;6u"), undefined);
    assert.equal(processes.length, disabledCount);
    await commands["dictate-info"].handler("", ctx); assert.match(notices.at(-1)!, /disabled; repair in \/dictate-settings/);
    assert.deepEqual(nativeKeybindings.getKeys("app.session.new"), ["super+k"]);
    // Repair saved conflict through settings. Save rechecks the effective manager,
    // including a binding changed after successful capture/test.
    const conflictSnapshot = loadSettings(path);
    choices = ["Local preferences", "Toggle shortcut: shift+ctrl+m (draft)", "alt+r", "Save", "Discard"];
    selection = async (_title, options) => {
      const choice = choices.shift(); assert(choice && options.includes(choice));
      if (choice === "Save") nativeKeybindings.setUserBindings({ "app.tools.expand": "alt+r" });
      return choice;
    };
    await commands["dictate-settings"].handler("", ctx);
    assert.deepEqual(loadSettings(path), conflictSnapshot);
    assert(notices.some(n => n.includes("Shortcut conflicts with Pi: app.tools.expand")));
    nativeKeybindings.setUserBindings({});
    choices = ["Local preferences", "Toggle shortcut: shift+ctrl+m (draft)", "alt+r", "Save"];
    selection = async (_title, options) => { const choice = choices.shift(); assert(choice && options.includes(choice)); return choice; };
    await commands["dictate-settings"].handler("", ctx);
    assert.equal(loadSettings(path).toggleShortcut, "alt+r");
    assert.deepEqual(Object.keys(shortcuts), []); // Repair remains pending /reload.
    writeFileSync(kbPath, "{}");
    await events.session_shutdown!({}, ctx); register(); await events.session_start!({}, ctx);
    assert.deepEqual(Object.keys(shortcuts), []);
    assert(inputListener);
    const sameListener = inputListener;
    await events.session_start!({}, ctx); assert.equal(inputListener, sameListener); // No duplicates.
    choices = ["Local preferences", "Toggle shortcut: alt+r (draft)", "Record shortcut", "Save"];
    await commands["dictate-settings"].handler("", ctx);
    assert.equal(loadSettings(path).toggleShortcut, "shift+ctrl+m");
    assert.equal(buildListenUrl(loadSettings(path).settings).includes("Shortcut"), false);
    assert.match(notices.at(-1)!, /active alt\+r; requested shift\+ctrl\+m/);
    await events.session_shutdown!({}, ctx); register(); await events.session_start!({}, ctx);
    assert.deepEqual(Object.keys(shortcuts), []);
    assert(inputListener);
    assert.equal(await input("\u001br"), undefined);
    await input("\u001b[109;6u"); assert.equal(processes.at(-1).kills, 0);
    await input("\u001bn"); assert(processes.at(-1).kills > 0);
    // Genuine Alt+1 survives Save/reload; a later ambiguous Alt+1/Alt+M event
    // must reach the native action, not an unconditional editor registration.
    captureRaw = "\u001b[49;3u";
    choices = ["Local preferences", "Toggle shortcut: shift+ctrl+m (draft)", "Record shortcut", "Save"];
    await commands["dictate-settings"].handler("", ctx);
    assert.equal(loadSettings(path).toggleShortcut, "alt+1");
    writeFileSync(kbPath, JSON.stringify({ "app.tools.expand": "alt+m" }));
    await events.session_shutdown!({}, ctx); assert.equal(inputListener, undefined);
    register(); await events.session_start!({ reason: "reload" }, ctx);
    assert(inputListener); assert.deepEqual(Object.keys(shortcuts), []);
    const beforeAmbiguous = processes.length, beforeNative = nativeDispatches;
    assert.equal(await input("\u001b[49::109;3u"), undefined);
    assert.equal(nativeDispatches, beforeNative + 1); assert.equal(processes.length, beforeAmbiguous);
    assert.equal(await input("\u001b[109;6u"), undefined); // Old toggle is inactive.
    await input("\u001b[49;3u"); assert.equal(processes.length, beforeAmbiguous + 1);
    assert.equal(await input("\u001b[49::109;3u"), undefined);
    assert.equal(nativeDispatches, beforeNative + 2); assert.equal(processes.at(-1).kills, 0);
    await input("\u001b[49::49;3u"); assert(processes.at(-1).kills > 0);
    for (const native of ["{broken", '{"app.session.new":"alt+n"}']) {
      await events.session_shutdown!({}, ctx); writeFileSync(kbPath, native);
      register(); await events.session_start!({}, ctx);
      assert.deepEqual(Object.keys(shortcuts), []); assert.equal(inputListener, undefined);
      assert.match(notices.at(-1)!, /disabled/); assert.equal(readFileSync(kbPath, "utf8"), native);
    }
    await events.session_shutdown!({}, ctx); register();
    await events.session_start!({}, { ...ctx, mode: "rpc" });
    assert.deepEqual(Object.keys(shortcuts), []);
  } finally {
    events.session_shutdown?.({}, ctx); globalThis.WebSocket = originalSocket;
    mock.restoreAll();
    if (priorKey === undefined) delete process.env.DEEPGRAM_API_KEY; else process.env.DEEPGRAM_API_KEY = priorKey;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordShortcut raw capture, explicit TEST, repeat/release, cancel, preset safety and bounded consent", testRecordShortcut);

test("bounded native choices keep every selected model/language/list entry visible", async () => {
  const { boundedSelect } = await import("./settings-ui.js");
  for (const options of [[...TOGGLE_SHORTCUTS], Object.keys(MODEL_LANGUAGES), [...languages("nova-3")], Array.from({ length: 200 }, (_, i) => `Entry ${i}`)]) {
    for (const [width, rows] of [[80, 24], [60, 20]]) {
      let component: any;
      const ctx = { ui: { custom: (factory: Function) => new Promise(resolve => {
        component = factory({ terminal: { rows }, requestRender() {} }, { fg: (_: string, text: string) => text }, {}, resolve);
      }) } } as unknown as ExtensionContext;
      const pending = boundedSelect(ctx, "Long choices", options, "A description ".repeat(100));
      for (let i = 0; i < options.length; i++) {
        const lines: string[] = component.render(width);
        assert(lines.length <= rows - 6);
        assert(lines.every(line => line.length <= width));
        assert.equal(lines.find(line => line.startsWith("→ "))?.slice(2), options[i]);
        if (i < options.length - 1) component.handleInput("\u001b[B");
      }
      component.handleInput("\r");
      assert.equal(await pending, options.at(-1));
    }
  }
});

test("long callback URL inspection is complete and origin/method stay beside bounded consent", async () => {
  const { confirmCallback } = await import("./settings-ui.js");
  const callback = "https://example.com:8443/" + "x".repeat(1900) + "?end=visible";
  let component: any;
  const terminal = { rows: 24 };
  const ctx = { mode: "tui", ui: { custom: (factory: Function) => new Promise(resolve => {
    component = factory({ terminal, requestRender() {} }, { fg: (_: string, text: string) => text }, {}, resolve);
  }) } } as unknown as ExtensionContext;
  const pending = confirmCallback(ctx, { ...defaults(), callback, callback_method: "PUT" });
  const render = () => {
    const lines: string[] = component.render(80);
    assert(lines.length <= terminal.rows - 6);
    assert(lines.every(line => line.length <= 80));
    return lines;
  };
  let lines = render();
  assert(lines.some(line => line.includes("Origin: https://example.com:8443")));
  assert(lines.some(line => line.includes("Method: PUT")));
  assert(lines.some(line => line.startsWith("→ Deny")));
  component.handleInput("\u001b[B"); render(); component.handleInput("\r");
  const inspected: string[] = [];
  const expected = new URL(callback).href;
  while (inspected.join("").length < expected.length) {
    lines = render();
    assert(!lines.some(line => line.includes("Approve this recording")));
    inspected.push(lines.find(line => line.startsWith("→ "))!.slice(2).trimEnd());
    component.handleInput("\u001b[B");
    assert(inspected.length < 100);
  }
  assert.equal(inspected.join(""), expected);
  component.handleInput("\u001b");
  for (let i = 0; i < 3; i++) {
    lines = render();
    assert(lines.some(line => line.includes("Origin: https://example.com:8443")));
    assert(lines.some(line => line.includes("Method: PUT")));
    if (i < 2) component.handleInput("\u001b[B");
  }
  assert(lines.some(line => line.startsWith("→ Approve this recording")));
  component.handleInput("\r"); assert.equal(await pending, true);

  const resized = confirmCallback(ctx, { ...defaults(), callback });
  render();
  component.handleInput("\u001b[B"); render();
  component.handleInput("\u001b[B"); render();
  terminal.rows = 10;
  lines = render();
  assert(!lines.some(line => line.includes("Approve this recording")));
  component.handleInput("\r");
  component.handleInput("\u001b"); assert.equal(await resized, false);
  terminal.rows = 24;

  // A huge origin cannot be hidden above actionable consent.
  const hugeOrigin = "https://" + "a".repeat(1500) + ".example.com/path";
  const denied = confirmCallback(ctx, { ...defaults(), callback: hugeOrigin });
  lines = render();
  assert(lines[0]!.includes("Resize terminal"));
  assert(!lines.some(line => line.includes("Approve this recording")));
  component.handleInput("\r"); // No approval action exists.
  component.handleInput("\u001b"); assert.equal(await denied, false);
  assert.equal(await confirmCallback({ mode: "rpc" } as ExtensionContext, { ...defaults(), callback }), false);
});
