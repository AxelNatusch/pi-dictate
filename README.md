# pi-dictate

Voice dictation inside [Pi](https://pi.dev), using Deepgram streaming speech-to-text. Speak, stop, and append the transcript to the focused input—without a separate desktop app.

**[Installation and agent setup guide → INSTALL.md](INSTALL.md)**

This private repository is maintained from the MIT-licensed [original by amosblomqvist](https://github.com/amosblomqvist/pi-dictate). It adds configurable Deepgram settings, custom toggle shortcuts, and model/version information. See [LICENSE](LICENSE).

## Usage

1. Focus the Pi chat editor or a text input in a dialog.
2. Tap **Alt+M** to start recording; the status row shows a microphone-level meter.
3. Tap the same key to stop. The finalized transcript is appended to the input focused at completion.
4. **Alt+N** cancels recording and discards the transcript.

| Command | Purpose |
| --- | --- |
| `/dictate-settings` | Edit Deepgram settings and local shortcut preferences |
| `/dictate-info` | Show active/pending shortcut, requested model, and latest served model/version |
| `/reload` | Load extension changes and apply a saved shortcut |

Audio is sent to Deepgram while recording. This is **transcription, not translation**. Interim results are not inserted as live text. In opaque dialogs, focus the actual text field first; the extension cannot inspect their internal selection state.

## Change the toggle shortcut

Open `/dictate-settings` → **Local preferences** → **Toggle shortcut** → **Record shortcut**.

- Press your preferred chord, release it, then press it again to test. Testing does not activate the microphone.
- Known conflicts with Pi's effective bindings and Cancel aliases are rejected, along with unsafe or ambiguous input.
- Choose **Save**, then `/reload`. Until reload, the old shortcut still starts and stops recording.

Alt+M/R/S/T presets are conveniences, not the only available choices. Custom combinations depend on what the terminal sends and Pi can recognize. Other extensions, Windows/desktop, terminal, and tmux conflicts **cannot be certified**. Repeat the test after changing terminal configuration; tap rather than hold because legacy autorepeat may be indistinguishable from another press.

Pi treats some legacy Alt+N input as Alt+Down. Cancel therefore takes priority only during dictation/confirmation; idle input passes to Pi. If safe raw input or native binding checks are unavailable, dictation stays disabled with an explanation. Settings and info remain available for recovery.

## Deepgram settings

Settings use grouped menus, selectors, and editable lists. Changes remain a draft until **Save**; **Discard** leaves saved preferences unchanged. API changes apply to the next recording without reload. Settings cannot be changed during recording or callback confirmation.

First-run settings explicitly select **Nova-3**, **linear16**, **16,000 Hz**, and **one channel**. Other request parameters are omitted so Deepgram's defaults apply: English, latest model revision, punctuation/smart formatting off, and 10 ms endpointing. Endpointing segments speech; it does not stop the microphone.

The **Previous dictation preset** restores smart formatting, punctuation, and 300 ms endpointing. The **Provider defaults preset** returns to initial settings. Both clear optional API overrides/lists/callbacks but preserve the local shortcut, and require explicit Save.

| Section | Request settings |
| --- | --- |
| Model & language | `model`, `language`, `version` |
| Terminology & search | `keyterm`, `keywords`, `replace`, `search` |
| Formatting | `smart_format`, `punctuate`, `numerals`, `dictation`, `profanity_filter`, `filler_words`, `measurements` |
| Privacy | `redact`, `mip_opt_out` |
| Segmentation & events | `no_delay`, `endpointing`, `interim_results`, `utterance_end_ms`, `vad_events` |
| Speaker & entity metadata | `diarize`, `diarize_model`, `detect_entities` |
| Audio | `encoding`, `sample_rate`, `channels`, `multichannel` |
| Tracking & callbacks | `tag`, `extra`, `callback`, `callback_method` |

These are 29 streaming-schema properties plus three documented feature-guide options; the schema alone is not exhaustive. Model/language dependencies are validated before saving.

- **Keyterms:** Nova-3 plain terms or phrases, one list entry each. No weights or comma-separated lists. Deepgram enforces a total **500-token** budget; there is no local tokenizer. Legacy `keywords` apply to older models. Search is limited to 50 terms.
- **Metadata:** `/dictate-info` shows safe counts, not speaker labels, entity values, search highlights, or partial transcripts in the editor. Multichannel finals remain arrival-ordered and unlabeled. Whitespace is normalized, including spoken paragraph/newline commands.
- **Audio:** raw linear16, linear32 float, A-law, and mu-law are supported with matching SoX capture settings. Other codecs and account-only custom models are shown as unavailable rather than sent with incorrect parameters.
- **Callbacks:** each recording requires separate TUI consent showing the destination. Inspecting or saving a URL does not approve delivery. Callback mode may divert results away from the local editor. Non-POST methods are listed by the schema but are not live-certified.

## Preferences and privacy

Preferences are stored outside the repository in Pi's agent directory: normally `~/.pi/agent/pi-dictate.json`, or the directory selected by `PI_CODING_AGENT_DIR`. The shortcut is separate from API parameters and is never sent to Deepgram.

Saves use private file permissions, atomic replacement, and stale-content checks. Reopen settings if another instance changed them. Invalid files are not silently replaced; repair or move them aside after preserving a backup. Symlink configs are rejected. A stale `.lock` should only be removed after verifying that no instance is saving. External editors can still race with advisory locks.

**Never put API keys in preferences, repository files, URLs, tags, or shell startup files.** The extension reads `DEEPGRAM_API_KEY` from Pi's process environment. It does not log transcript content, terminology lists, authenticated URLs, or raw provider error bodies. Redaction is not a guarantee that all sensitive information will be removed. Review [Deepgram pricing](https://deepgram.com/pricing/) and data policies before sending audio.

## API and version reference

| Component | Current integration |
| --- | --- |
| Extension | `0.2.0` (`package.json`) |
| Deepgram API | Native WebSocket `wss://api.deepgram.com/v1/listen` |
| Deepgram SDK | **None**; no SDK dependency/version |
| Model | Nova-3 initially; selectable public models and variants |
| Model revision | Provider `latest` initially; actual returned revision/UUID shown by `/dictate-info` after a response |
| Compatibility evidence | Node 22.22.1; development Pi APIs pinned to 0.84.3; installed Pi 0.85.1 loader checks |

API version, model revision, extension version, and SDK version are distinct. Served model metadata is session-local and reset for each recording. No Flux, prerecorded, or voice-agent APIs are used.

Official references for humans and coding agents:

- [Streaming API: requests, defaults, and response schemas](https://developers.deepgram.com/reference/speech-to-text/listen-streaming)
- [Models and languages](https://developers.deepgram.com/docs/models-languages-overview) · [Model versions](https://developers.deepgram.com/docs/version) · [Changelog](https://deepgram.com/changelog/)
- [Keyterm prompting](https://developers.deepgram.com/docs/keyterm) · [Smart formatting](https://developers.deepgram.com/docs/smart-format) · [Endpointing](https://developers.deepgram.com/docs/endpointing)
- [Filler words](https://developers.deepgram.com/docs/filler-words) · [Measurements](https://developers.deepgram.com/docs/measurements) · [Redaction](https://developers.deepgram.com/docs/redaction) · [Entity types](https://developers.deepgram.com/docs/supported-entity-types)
- [Agent-readable documentation index](https://developers.deepgram.com/llms.txt); append `.md` to individual documentation URLs.

## Development

```sh
npm ci --ignore-scripts
npm run check
npm test
git diff --check
```

Tests use Node's test runner with experimental module mocking; recorder and WebSocket boundaries are mocked. The current implementation passed 15 offline tests and independent review. Physical keyboard, microphone, WSL audio, live provider, and callback behavior still require manual verification. Do not start billable recording or callback tests without explicit permission.

The legacy clipboard fallback uses macOS-only `pbcopy` and is **unsupported on Linux/WSL**. Keep an input focused; do not assume a no-focus transcript was saved. For setup checks and troubleshooting, see [INSTALL.md](INSTALL.md#troubleshooting).
