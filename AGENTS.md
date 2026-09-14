# pi-dictate agent guide

## Installing on another computer

Read [INSTALL.md](INSTALL.md) completely and follow the machine's existing setup policy. The repository is private. Use exactly one global Pi package source: this Git repository or a stable local checkout. No fixed username or absolute installation path is required.

Never write API keys to source, dotfiles, preferences, logs, or chat. Have the user supply `DEEPGRAM_API_KEY` privately to the launching process. Ask separately before microphone capture, billable API requests, or external callback tests. Report offline and live verification separately.

## Development

- Read [README.md](README.md) and the relevant official Deepgram references before changing API behavior. We use native WebSocket `/v1/listen`, not the Deepgram SDK or Flux API.
- Read installed Pi extension/TUI/keybinding documentation before changing integration code. Effective native input semantics—not guessed default bindings—control shortcut safety.
- Preserve provider-default omission, recorder/query agreement, local-only shortcut preferences, per-recording callback consent, and fail-closed shortcut checks.
- Keep secrets and machine-specific settings out of Git. Preserve the upstream MIT license and attribution.
- Use existing native Pi UI components and Node built-ins; no runtime dependencies are currently needed.
- Run `npm ci --ignore-scripts` for development setup, then `npm run check`, `npm test`, and `git diff --check` after changes. Tests must not activate real microphones or send provider/callback requests.
- Commit or push only when requested. Update documentation/version information when behavior or dependencies change.
