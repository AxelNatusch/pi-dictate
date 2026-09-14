import type { ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey, type Keybinding, type KeyId } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SHORTCUT_WARNING = "Other extensions, Windows/desktop, WezTerm and tmux conflicts cannot be detected. Tap, release, then tap again: legacy autorepeat is indistinguishable from presses.";
// Witnesses, not a terminal parser: native matching decides which aliases overlap.
const legacySamples = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)).flatMap(s => [s, `\u001b${s}`]);
const specialLegacySamples = ["\u001bOe", "\u001b[e", "\u001bOP", "\u001bOQ", "\u001bOR", "\u001bOS", ...[15, 17, 18, 19, 20, 21, 23, 24].map(n => `\u001b[${n}~`)];
const namedSamples: Record<string, string> = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" };
const tildeKeys: Record<string, number> = { insert: 2, delete: 3, pageup: 5, pagedown: 6 };
const codepoints: Record<string, number> = { escape: 27, esc: 27, enter: 13, return: 13, tab: 9, space: 32, backspace: 127 };
const reservedKeys = ["escape", "enter", "tab", "space", "backspace", "delete", "clear"];
function reservedInput(data: string): boolean {
  const parsed = parseKey(data) ?? "", prefix = parsed.slice(0, parsed.lastIndexOf("+") + 1);
  return data === "\u001b\u001b" || reservedKeys.includes(parsed.split("+").at(-1)!) ||
    reservedKeys.some(key => matchesKey(data, key as KeyId) || matchesKey(data, `${prefix}${key}` as KeyId));
}

function samples(key: string): string[] {
  const parts = key.toLowerCase().split("+"), base = parts.pop()!;
  const modifier = 1 + (parts.includes("shift") ? 1 : 0) + (parts.includes("alt") ? 2 : 0) + (parts.includes("ctrl") ? 4 : 0) + (parts.includes("super") ? 8 : 0);
  const code = base.length === 1 ? base.charCodeAt(0) : codepoints[base];
  const explicit = code !== undefined ? `\u001b[${code};${modifier}u` : namedSamples[base] ? `\u001b[1;${modifier}${namedSamples[base]}` : tildeKeys[base] ? `\u001b[${tildeKeys[base]};${modifier}~` : "";
  return [explicit, ...legacySamples, ...specialLegacySamples].filter(data => data && matchesKey(data, key as KeyId));
}

export function canonicalShortcut(value: unknown): KeyId {
  if (typeof value !== "string" || value.length > 80 || !/^(?:(?:shift|ctrl|alt|super)\+)*(?:[a-z0-9`\-=\[\]\\;',./!@#$%^&*()_|~{}:<>?]|escape|esc|enter|return|tab|space|backspace|delete|insert|clear|home|end|pageup|pagedown|up|down|left|right|f(?:[1-9]|1[0-2]))$/i.test(value)) {
    throw new Error("toggleShortcut: unsupported native key identifier");
  }
  const witnesses = samples(value);
  const canonical = witnesses.map(parseKey).find(key => key && matchesKey(witnesses[0]!, key as KeyId));
  if (!canonical) throw new Error("toggleShortcut: native parser/matcher cannot reliably represent this key");
  const base = canonical.split("+").at(-1)!;
  if ((!/(?:ctrl|alt|super)\+/.test(canonical) && !/^f\d+$/.test(canonical)) ||
      reservedKeys.includes(base) || witnesses.some(reservedInput)) {
    throw new Error("toggleShortcut: reserved typing/navigation key or unsafe terminal alias");
  }
  if (canonical === "alt+n" || canonical === "alt+down" || witnesses.some(data => matchesKey(data, "alt+n"))) throw new Error("toggleShortcut: conflicts with dictate.cancel (Cancel dictation, alt+n / legacy alt+down)");
  return canonical as KeyId;
}

export function shortcutConflicts(key: KeyId, kb: KeybindingsManager, received?: string): string[] {
  const witnesses = [...samples(key), ...(received ? [received] : [])];
  const conflicts = Object.keys(kb.getEffectiveConfig()).filter(id => witnesses.some(data => kb.matches(data, id as Keybinding)))
    .map(id => `${id} (${kb.getDefinition(id as Keybinding)?.description ?? id})`);
  // TUI.handleTerminalInput hard-codes this outside the configurable manager.
  if (witnesses.some(data => matchesKey(data, "shift+ctrl+d"))) conflicts.push("Pi TUI debug (fixed shift+ctrl+d)");
  return conflicts;
}
export function checkShortcut(key: unknown, kb: KeybindingsManager, received?: string): KeyId {
  const canonical = canonicalShortcut(key);
  if (received && ambiguousShortcutInput(received)) throw new Error("Unsupported ambiguous chord: multiple native key identities");
  if (received && matchesKey(received, "alt+n")) throw new Error("toggleShortcut: conflicts with dictate.cancel (Cancel dictation, alt+n)");
  const conflicts = shortcutConflicts(canonical, kb, received);
  if (conflicts.length) throw new Error(`Shortcut conflicts with Pi: ${conflicts.join(", ")}`);
  // Alt+Down shares legacy ESC n, but Cancel only owns that byte while dictating.
  // An explicit native Alt+N binding is never taken over, even modally.
  const cancelConflicts = Object.keys(kb.getEffectiveConfig()).filter(id => kb.matches("\u001b[110;3u", id as Keybinding))
    .map(id => `${id} (${kb.getDefinition(id as Keybinding)?.description ?? id})`);
  if (cancelConflicts.length) throw new Error(`Cancel alt+n conflicts with Pi: ${cancelConflicts.join(", ")}. Repair native bindings before enabling dictation.`);
  return canonical;
}

/** Reject malformed files instead of trusting native reload's silent fallback to defaults. No writes. */
export function refreshKeybindings(kb: KeybindingsManager, agentDir: string): void {
  if (typeof kb?.reload !== "function" || typeof kb.getEffectiveConfig !== "function") throw new Error("Effective Pi keybindings unavailable");
  const path = join(agentDir, "keybindings.json");
  let raw: string | undefined;
  try { raw = readFileSync(path, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot read native keybindings.json; dictation disabled"); }
  if (raw !== undefined) {
    let data: unknown;
    try { data = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch { throw new Error("Malformed native keybindings.json; dictation disabled"); }
    if (!data || typeof data !== "object" || Array.isArray(data) || !Object.values(data).every(v => typeof v === "string" || Array.isArray(v) && v.every(k => typeof k === "string"))) {
      throw new Error("Invalid native keybindings.json; dictation disabled");
    }
  }
  kb.reload();
  // Detect ordinary external edits during native reload; advisory only, not a filesystem transaction.
  let after: string | undefined;
  try { after = readFileSync(path, "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Cannot verify native keybindings.json"); }
  if (after !== raw) throw new Error("Native keybindings changed during validation; run /reload again");
}

/** Use the actual injected manager; an immediately closed UI never takes modal input ownership. */
export function withKeybindings<T>(ctx: ExtensionContext, action: (kb: KeybindingsManager) => T): Promise<T> {
  return ctx.ui.custom<T>((_tui, _theme, kb, done) => {
    done(action(kb));
    return { render: () => [], invalidate() {} };
  });
}

/** Pi can match both a Kitty primary key and a distinct base-layout key while
 * parseKey returns only one. Reject that lost identity, not harmless modifier aliases.
 * Only extract the base-layout form; native parsing/matching still decides identity.
 */
export function ambiguousShortcutInput(data: string): boolean {
  if (data.length > 128) return true; // Same single-event bound as capture; never claim oversized input.
  const alternate = /^\u001b\[(\d+):\d*:(\d+)((?:;\d+)?(?::\d+)?u)$/.exec(data);
  if (!alternate) return false;
  const identities = [alternate[1], alternate[2]].map(code => parseKey(`\u001b[${code}${alternate[3]}`))
    .filter((key): key is KeyId => !!key && matchesKey(data, key as KeyId));
  return new Set(identities).size > 1;
}

export function receivedShortcut(data: string, kb: KeybindingsManager): KeyId | undefined {
  if (isKeyRelease(data) || isKeyRepeat(data)) return undefined;
  // Native parser treats unknown Kitty event numbers as presses. Fail closed instead.
  if (/;\d+:(?![123][u~ABCDHF]$)\d+[u~ABCDHF]$/.test(data)) throw new Error("Unsupported terminal key event type");
  const key = data.length <= 128 ? parseKey(data) : undefined;
  if (!key || !matchesKey(data, key as KeyId)) throw new Error("Unsupported input: native parser/matcher must recognize one terminal chord (no paste)");
  try {
    if (reservedInput(data)) throw new Error("toggleShortcut: reserved typing key or unsafe terminal alias");
    return checkShortcut(key, kb, data);
  }
  catch (e) { throw new Error(`Received: ${key}. ${e instanceof Error ? e.message : "Unsupported shortcut"}`); }
}
