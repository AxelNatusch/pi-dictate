import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { MODEL_LANGUAGES, NUMERAL_LANGUAGES, PROFANITY_LANGUAGES } from "./models.js";
import { canonicalShortcut } from "./shortcuts.js";
import type { KeyId } from "@earendil-works/pi-tui";

export const EXTENSION_VERSION = "0.2.0";
// Local preference, never a Deepgram query parameter. Avoid Pi defaults (including WSL).
export const TOGGLE_SHORTCUTS = ["alt+m", "alt+r", "alt+s", "alt+t"] as const;
export type ToggleShortcut = KeyId;
export const DEFAULT_TOGGLE_SHORTCUT: ToggleShortcut = "alt+m";
export function shortcutInfo(active: ToggleShortcut | undefined, requested: ToggleShortcut): string {
  return `Toggle shortcut: ${active ? `active ${active}` : "disabled; repair in /dictate-settings"}${requested === active ? "" : `; requested ${requested} (pending /reload)`}. Cancel: alt+n${active ? "" : " (disabled)"}.`;
}
export const BOOLEAN_KEYS = ["smart_format", "punctuate", "numerals", "dictation", "profanity_filter", "mip_opt_out", "interim_results", "vad_events", "diarize", "detect_entities", "multichannel", "no_delay", "filler_words", "measurements"] as const;
export const LIST_KEYS = ["keyterm", "keywords", "replace", "search", "redact", "tag", "extra"] as const;
export type Settings = Partial<Record<typeof BOOLEAN_KEYS[number], boolean> & Record<typeof LIST_KEYS[number], string[]> & {
  model: string; language: string; version: string; encoding: string; sample_rate: number; channels: number;
  endpointing: number | false; utterance_end_ms: number; diarize_model: string; callback: string; callback_method: string;
}>;
export type SettingKey = keyof Settings;
export const ENCODINGS = ["linear16", "linear32", "flac", "alaw", "mulaw", "amr-nb", "amr-wb", "opus", "ogg-opus", "speex", "g729"];
// Streaming entity inventory: https://developers.deepgram.com/docs/supported-entity-types
export const ENTITY_REDACTIONS = [
  "account_number", "age", "bank_account", "cardinal", "credit_card", "credit_card_expiration", "cvv",
  "date", "date_interval", "dob", "email_address", "event", "filename", "gender_sexuality", "healthcare_number",
  "ip_address", "location", "location_address", "location_city", "location_coordinate", "location_country",
  "location_state", "location_zip", "money", "name", "name_given", "name_family", "name_medical_professional",
  "numerical_pii", "occupation", "ordinal", "origin", "passport_number", "password", "percent", "phone_number",
  "physical_attribute", "ssn", "time", "url", "username", "vehicle_id", "condition", "drug", "injury", "blood_type",
  "medical_process", "statistics", "language", "marital_status", "organization", "political_affiliation", "religion",
  "routing_number", "zodiac_sign",
];
export const REDACTIONS = ["true", "false", "numbers", "aggressive_numbers", "pci", "pii", "phi", "pin", "expiration", ...ENTITY_REDACTIONS];
export const AUDIO_ENCODINGS = ["linear16", "linear32", "alaw", "mulaw"];
export const AUDIO_UNAVAILABLE = "Unavailable: recorder streaming framing/encoder not verified; choose raw PCM, A-law or mu-law.";
export const CUSTOM_UNAVAILABLE = "Unavailable: custom models require Enterprise account-specific IDs and verified language availability; no account discovery is performed.";
export function defaults(preset: "dictation" | "provider" = "provider"): Settings {
  return { model: "nova-3", encoding: "linear16", sample_rate: 16000, channels: 1,
    ...(preset === "dictation" ? { endpointing: 300, smart_format: true, punctuate: true, interim_results: false } : {}) };
}
export function languages(model?: string): readonly string[] {
  // The model feature guide documents base-general when model is omitted.
  return MODEL_LANGUAGES[model ?? "base-general"] ?? [];
}
const controls = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
export const safeText = (value: unknown): string => typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "").slice(0, 160) : "unknown";
function fail(message: string): never { throw new Error(message); }
function text(value: unknown, max = 2048): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && value.length <= max && !controls.test(value);
}
export function validateCallback(value: string): URL {
  if (!text(value) || /\s|\\|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value) || !/^(https?|wss?):\/\//.test(value)) fail("callback: use an absolute http(s) or ws(s) URL without whitespace or controls");
  let url: URL;
  try { url = new URL(value); } catch { return fail("callback: invalid URL"); }
  if (!url.hostname || url.username || url.password || url.hash || (url.port && !["80", "443", "8080", "8443"].includes(url.port))) fail("callback: credentials/fragments forbidden; allowed ports are 80, 443, 8080, 8443");
  return url;
}

export function validateSettings(input: unknown): Settings {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("settings must be an object");
  const result: Settings = {};
  const scalarKeys = ["model", "language", "version", "encoding", "sample_rate", "channels", "endpointing", "utterance_end_ms", "diarize_model", "callback", "callback_method"];
  for (const [key, value] of Object.entries(input)) {
    if ((BOOLEAN_KEYS as readonly string[]).includes(key)) {
      if (typeof value !== "boolean") fail(`${key}: expected boolean`);
    } else if ((LIST_KEYS as readonly string[]).includes(key)) {
      const limit = key === "search" ? 50 : key === "keywords" ? 100 : 200;
      if (!Array.isArray(value) || value.length > limit || !value.every(v => text(v, key === "tag" ? 128 : 2048))) {
        fail(`${key}: invalid list (maximum ${limit} entries; text 2048 characters, tags 128)`);
      }
      if (key === "keyterm" && value.some(v => /[,;]|:\s*[+-]?(?:\d|\.)/.test(v))) fail("keyterm: plain terms only; no weights or comma/semicolon lists");
      if (key === "keywords" && value.some(v => !/^[^:\s]+(?::[+-]?(?:\d+(?:\.\d*)?|\.\d+))?$/.test(v))) fail("keywords: use word or word:finite-intensifier");
      if (key === "keywords" && value.some(v => v.includes(":") && !Number.isFinite(Number(v.split(":")[1])))) fail("keywords: intensifier must be finite");
      if (key === "replace" && value.some(v => !v.split(":")[0]?.trim() || v.split(":").length > 2)) fail("replace: use find:replacement or find (delete)");
      if (key === "extra" && value.some(v => !/^[^:]+:.+$/.test(v))) fail("extra: use key:value");
      if (key === "redact" && (value.some(v => !REDACTIONS.includes(v)) || (value.includes("false") && value.length > 1))) fail("redact: select documented v1 modes; false cannot be combined");
    } else if (scalarKeys.includes(key)) {
      if (["sample_rate", "channels", "endpointing", "utterance_end_ms"].includes(key)) {
        if (!(key === "endpointing" && value === false) && (typeof value !== "number" || !Number.isSafeInteger(value) || value < (key === "endpointing" ? 0 : 1) || value > 2147483647)) fail(`${key}: expected nonnegative int32 (positive for audio/utterance end)`);
      } else if (!text(value, key === "callback" ? 2048 : 128)) fail(`${key}: invalid text`);
    } else fail("Unknown settings field (file unchanged)");
    Object.assign(result, { [key]: value });
  }
  if (result.model === "custom") fail(CUSTOM_UNAVAILABLE);
  if (result.model !== undefined && !Object.hasOwn(MODEL_LANGUAGES, result.model)) fail("model: not a documented public v1 model");
  if (!languages(result.model).includes(result.language ?? "en")) fail("language: not documented for this model; choose a compatible language");
  if (!AUDIO_ENCODINGS.includes(result.encoding ?? "")) fail(AUDIO_UNAVAILABLE);
  // App capture bounds, not claimed provider limits. SoX device capability is checked by recorder startup.
  if (result.sample_rate === undefined || result.sample_rate < 8000 || result.sample_rate > 192000) fail("sample_rate: app capture range is 8000–192000 Hz");
  if (result.channels === undefined || result.channels > 32) fail("channels: app capture range is 1–32; device must support the requested channels");
  if (result.multichannel && result.channels < 2) fail("multichannel requires at least 2 captured channels");
  if (result.version && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(result.version)) fail("version: use latest, a documented build, UUID, or access-granted version name");
  if (result.diarize_model && !["latest", "v1"].includes(result.diarize_model)) fail("diarize_model: streaming supports latest or v1 only");
  if (result.diarize !== undefined && result.diarize_model !== undefined) fail("diarize and diarize_model cannot both be sent (even diarize=false)");
  if (result.utterance_end_ms !== undefined && (result.interim_results !== true || result.utterance_end_ms < 1000 || result.utterance_end_ms > 5000)) fail("utterance_end_ms requires interim_results=true and 1000–5000 ms");
  const model = result.model ?? "base-general", lang = result.language ?? "en", english = lang === "en" || lang.startsWith("en-");
  if (result.keyterm?.length && !model.startsWith("nova-3")) fail("keyterm requires Nova-3; older models use keywords");
  if (result.keywords?.length && model.startsWith("nova-3")) fail("keywords unavailable on Nova-3; use keyterm");
  if (result.keywords?.some(v => Number(v.split(":")[1]) < 0) && !model.startsWith("base") && !["meeting", "phonecall", "finance", "conversationalai", "voicemail", "video"].includes(model)) fail("keyword suppression requires Base");
  if (result.filler_words && (!english || !["nova", "nova-general", "nova-2", "nova-2-general", "nova-3", "nova-3-general"].includes(model))) {
    fail("filler_words requires English and a Nova/Nova-2/Nova-3 general model");
  }
  if (result.measurements && !english) fail("measurements requires English");
  // no_delay is documented for streaming formatting, entities and redaction; no language/model restriction is stated.
  if (result.dictation && (!english || result.punctuate !== true)) fail("dictation requires English and explicit punctuate=true");
  if (result.detect_entities && (!english || !/^(nova|enhanced)/.test(model))) fail("detect_entities requires English and Nova/Enhanced (not Base)");
  if (result.numerals && !NUMERAL_LANGUAGES.includes(lang) && !(lang === "multi" && model.startsWith("nova-3"))) fail("numerals: language not documented as supported");
  if (result.profanity_filter && !PROFANITY_LANGUAGES.includes(lang) && lang !== "multi") fail("profanity_filter: language not documented as supported");
  const redactions = result.redact?.filter(v => v !== "false") ?? [];
  if (redactions.some(v => !["true", "numbers", "aggressive_numbers"].includes(v)) && !english) fail("entity redaction requires English");
  if (redactions.length && !["da", "nl", "en", "fr", "de", "it", "no", "pl", "pt", "es", "sv", "multi"].includes(lang.split("-")[0]!)) fail("number redaction is unavailable for this streaming language");
  if (result.callback) validateCallback(result.callback);
  if (result.callback_method && (!result.callback || !["POST", "GET", "PUT", "DELETE"].includes(result.callback_method))) fail("callback_method requires a callback and POST/GET/PUT/DELETE");
  if (result.callback_method && result.callback?.startsWith("ws")) fail("callback_method is HTTP-only; omit for WebSocket callbacks");
  if (Buffer.byteLength(JSON.stringify(result)) > 65536) fail("Settings exceed app size limit (64 KiB)");
  return result;
}
export function buildListenUrl(settings: Settings, callbackApproved = false): string {
  const valid = validateSettings(settings);
  if (valid.callback && !callbackApproved) fail("Callback requires human confirmation for this recording");
  const url = new URL("wss://api.deepgram.com/v1/listen");
  for (const [key, value] of Object.entries(valid)) for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
  return url.href;
}

export interface Snapshot { settings: Settings; toggleShortcut: ToggleShortcut; raw: string | null }
function readRaw(path: string): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error("Cannot read pi-dictate.json (symlinks not followed)"); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65536) fail("pi-dictate.json must be a regular file under 64 KiB");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
export function loadSettings(path: string): Snapshot {
  const raw = readRaw(path);
  if (raw === null) return { settings: defaults(), toggleShortcut: DEFAULT_TOGGLE_SHORTCUT, raw };
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return fail("Malformed pi-dictate.json; file left unchanged. Repair or move it before continuing."); }
  if (!data || typeof data !== "object" || Array.isArray(data) || !["schemaVersion,settings", "schemaVersion,settings,toggleShortcut"].includes(Object.keys(data).sort().join()) || (data as { schemaVersion: unknown }).schemaVersion !== 1) fail("Unsupported pi-dictate.json schema; file left unchanged");
  const toggleShortcut = Object.hasOwn(data, "toggleShortcut") ? canonicalShortcut((data as { toggleShortcut: unknown }).toggleShortcut) : DEFAULT_TOGGLE_SHORTCUT;
  return { settings: validateSettings((data as { settings: unknown }).settings), toggleShortcut, raw };
}
export function saveSettings(path: string, settings: Settings, expectedRaw: string | null, toggleShortcut: ToggleShortcut): Snapshot {
  const valid = validateSettings(settings);
  toggleShortcut = canonicalShortcut(toggleShortcut);
  const raw = JSON.stringify({ schemaVersion: 1, settings: valid, toggleShortcut }, null, 2) + "\n";
  if (Buffer.byteLength(raw) > 65536) fail("Saved settings exceed app size limit (64 KiB)");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + ".lock", tmp = path + "." + randomUUID() + ".tmp";
  let lockFd: number;
  try { lockFd = openSync(lock, "wx", 0o600); } catch { return fail("Settings busy: another instance is saving (or a stale .lock needs manual removal)"); }
  try {
    if (readRaw(path) !== expectedRaw) fail("Settings changed in another instance; reopen /dictate-settings before saving");
    const fd = openSync(tmp, "wx", 0o600);
    try { writeFileSync(fd, raw); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, path);
    return { settings: valid, toggleShortcut, raw };
  } finally {
    try { unlinkSync(tmp); } catch {}
    closeSync(lockFd);
    try { unlinkSync(lock); } catch { /* A stale lock safely blocks subsequent saves. */ }
  }
}

export function recorderArgs(settings: Settings): string[] {
  const s = validateSettings(settings);
  const bits = s.encoding === "linear16" ? "16" : s.encoding === "linear32" ? "32" : "8";
  const encoding = { linear16: "signed-integer", linear32: "floating-point", alaw: "a-law", mulaw: "mu-law" }[s.encoding!]!;
  return ["-q", "--buffer", "512", "-r", String(s.sample_rate), "-c", String(s.channels), "-b", bits, "-e", encoding, "-L", "-t", "raw", "-"];
}
/** Stateful decoder keeps sample boundaries across arbitrary stdout chunks. */
export function audioMeter(encoding: string): (chunk: Buffer) => number {
  const bytes = encoding === "linear16" ? 2 : encoding === "linear32" ? 4 : 1;
  let remainder = Buffer.alloc(0);
  return chunk => {
    const buf = Buffer.concat([remainder, chunk]);
    const end = buf.length - buf.length % bytes;
    let sum = 0;
    for (let i = 0; i < end; i += bytes) {
      let sample: number;
      if (encoding === "linear16") sample = buf.readInt16LE(i) / 32768;
      else if (encoding === "linear32") sample = buf.readFloatLE(i);
      else if (encoding === "mulaw") {
        const v = ~buf[i]! & 255;
        const magnitude = (((v & 15) << 3) + 132) * 2 ** ((v >> 4) & 7) - 132;
        sample = (v & 128 ? -magnitude : magnitude) / 32768;
      } else {
        const v = buf[i]! ^ 0x55, exponent = (v >> 4) & 7;
        const magnitude = exponent === 0 ? ((v & 15) << 4) + 8 : (((v & 15) << 4) + 264) * 2 ** (exponent - 1);
        sample = (v & 128 ? magnitude : -magnitude) / 32768;
      }
      if (Number.isFinite(sample)) sum += sample * sample;
    }
    remainder = Buffer.from(buf.subarray(end));
    return end ? Math.min(1, Math.sqrt(sum / (end / bytes))) : 0;
  };
}
