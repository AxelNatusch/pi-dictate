# Install and set up pi-dictate

This guide is for a person or coding agent setting up **a different computer**. No checkout path or username from the original development machine is required. Repository: <https://github.com/AxelNatusch/pi-dictate> (private; access is required).

## Instructions for an installation agent

1. Inspect the OS, shell, existing Node/Pi installations, package manager, and `pi list` before changing anything. Follow that machine's instructions and use its existing installation methods.
2. Install only missing prerequisites. Ask before privileged installs, replacing existing software, or removing another dictation package.
3. Choose **one** installation method below. Do not enable both the local checkout and Git package, or the original upstream copy; duplicate listeners can toggle twice.
4. Never ask for an API key in chat or put it in source, shell history, dotfiles, logs, or committed files. Have the user enter it privately or use an existing secret manager.
5. Complete the offline checks first. Ask separately before microphone capture, billable Deepgram requests, or callback delivery.
6. Report installed versions, chosen source/path, `pi list` results, checks run, and anything not verified. Do not call setup complete merely because the package is listed.

A reusable request:

> Install pi-dictate from this repository globally for Pi. Follow INSTALL.md, reuse existing tools, and choose a local checkout if I plan to edit it. Do not write credentials to files or start microphone/network tests without asking. Tell me what remains to verify.

## 1. Prerequisites

- **Node.js and npm:** use Node 22.22.1 or a compatible current release. Tested Pi 0.85.1 requires Node >=22.19.0; check Pi's current requirements if installing a different version.
- **Pi:** tested development APIs are 0.84.3, with loader checks on 0.85.1. Later versions may change input internals; validate rather than assuming compatibility.
- **Git:** needed for either repository installation method.
- **SoX with `rec`:** microphone capture must work in the same environment that launches Pi.
- **Deepgram account/API key:** provision at <https://console.deepgram.com>. Transcription may incur charges.
- **Interactive terminal:** the extension needs Pi's native TUI and raw input; print/RPC modes are not dictation frontends.

Check existing tools:

```sh
node --version
npm --version
pi --version
git --version
rec --version
pi list
```

If Pi is missing, follow [Pi's official documentation](https://pi.dev). The documented npm installation is:

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Use the machine's established Node/npm installation and permissions; do not blindly add `sudo`, a second Node manager, or another global prefix. Pi's language-model authentication (`/login`) is separate from the Deepgram key.

### SoX by platform

**Ubuntu / Debian:**

```sh
sudo apt update
sudo apt install sox libsox-fmt-pulse
```

The PulseAudio plugin is useful with PulseAudio/PipeWire and WSLg. For other Linux distributions, install the corresponding SoX/audio-backend packages using the native package manager.

**macOS:** use the machine's established package manager to install SoX. If Homebrew is already the chosen manager, `brew install sox` provides `rec`. Grant microphone access to the terminal when requested. Configure Option as Alt/Meta if using Alt shortcuts.

**Windows:** use **WSL2 with WSLg** for this Linux-oriented setup; install Pi, Git and SoX inside WSL. Prefer a checkout in the WSL home filesystem, not `/mnt/c`. Windows microphone privacy settings, WSLg's audio service and the SoX backend must permit recording. Do not overwrite WSLg audio environment variables blindly. Native Windows capture is not verified; do not claim support just because Node/Pi runs there.

No microphone capture is needed to check `rec --version`. Actual WSL/macOS/Linux microphone operation remains a separate manual test.

## 2. Access the private repository

Git must be able to authenticate to GitHub with read access to `AxelNatusch/pi-dictate`. Use the existing SSH key/credential helper. If GitHub CLI is available, `gh auth login` and `gh auth setup-git` can configure HTTPS access interactively.

Do not embed a token in the repository URL. Verify access without cloning:

```sh
git ls-remote https://github.com/AxelNatusch/pi-dictate.git HEAD
```

If access is denied, resolve account/repository permissions first; installing the public upstream is not an equivalent fallback.

## 3. Choose one installation method

### A. Git package — simplest for use only

```sh
pi install git:github.com/AxelNatusch/pi-dictate
pi list
```

Pi manages the clone in its agent directory; no manual installation path is required. Without `-l`, installation is **global for the current OS user**, not system-wide. The Git source is unpinned and can be updated later.

### B. Local checkout — recommended for customization

Choose a stable directory you own. This example is portable; change it to match the machine's workspace convention:

```sh
mkdir -p "$HOME/projects/github.com/AxelNatusch"
git clone https://github.com/AxelNatusch/pi-dictate.git \
  "$HOME/projects/github.com/AxelNatusch/pi-dictate"
cd "$HOME/projects/github.com/AxelNatusch/pi-dictate"
pi install "$PWD"
pi list
```

If the directory already exists, inspect its origin and working tree instead of cloning over it. Pi references this checkout directly; keep it in place. Install the **whole repository**, not just `index.ts`: the extension imports sibling modules. No `npm ci` is needed for normal use because there are no extra runtime dependencies; Pi supplies its own extension libraries.

### Switching from an existing install

Inspect `pi list` and any manually installed dictation extensions before proceeding. After confirming the intended replacement with the user, use `pi remove <existing-source>` for the old package, then install the chosen source above. Do not delete a dirty checkout or unrelated settings. A manually copied extension must also be disabled or moved out of auto-discovery after preserving changes. Verify exactly one dictation source is active.

## 4. Supply the Deepgram key privately

The key must be in the environment of the process **launching Pi**. `/reload` cannot import a key from a different shell. Restart Pi from the configured shell if necessary. Prefer an existing password-manager/secret-manager process injection.

For a temporary session, enter the key at a hidden prompt. These commands contain no key literal and do not write it to disk.

**zsh:**

```zsh
read -rs 'DEEPGRAM_API_KEY?Deepgram API key: '; printf '\n'
export DEEPGRAM_API_KEY
pi
unset DEEPGRAM_API_KEY
```

**bash:**

```bash
read -rs -p 'Deepgram API key: ' DEEPGRAM_API_KEY; printf '\n'
export DEEPGRAM_API_KEY
pi
unset DEEPGRAM_API_KEY
```

The variable stays in that shell until unset; Pi and its child processes inherit it. Do not run `env`, enable shell tracing, echo the variable, or capture its value in agent output. Rotate a key that was previously exposed. Do not copy another machine's entire Pi auth/config directory to transport this one key.

## 5. Verify and configure

In Pi:

1. Run `/reload` if installing into an already running session.
2. Open `/dictate-info`: confirm the commands load and the toggle is active, or read the disabled-state reason. Served model information is **unknown until a real response**.
3. Open `/dictate-settings`; browse choices and test Discard. If desired, choose a language and add keyterms, then Save and reopen to check persistence.
4. To change the key: **Local preferences → Toggle shortcut → Record shortcut**. Press, release, press again to test, Save, then `/reload`. No microphone is used by this key test.

First-run defaults are Nova-3, raw mono 16 kHz PCM, Alt+M toggle, and provider defaults for optional settings. Default language is English; smart formatting and punctuation are off. The previous dictation preset is available explicitly. Preferences live in Pi's agent directory (`~/.pi/agent/pi-dictate.json` normally, or `PI_CODING_AGENT_DIR`); do not create a machine-specific path in source code.

**With explicit user permission**, perform a short billable smoke test: focus the main editor, tap the active key, speak a harmless sentence, tap again, verify text and `/dictate-info`. Then check cancellation. Do not use sensitive speech or enable callback destinations for a routine test. Record physical-key/microphone/provider results separately from offline checks.

## Updates, removal, and development

For a Git-package install:

```sh
pi update --extension git:github.com/AxelNatusch/pi-dictate
```

For a local checkout: inspect `git status`, preserve local edits, then use `git pull --ff-only` when appropriate. Do not reset/clean local changes to force an update. Run `/reload` afterward. Pi itself is updated separately.

Remove the extension with `pi remove <source-shown-by-pi-list>`, then `/reload`. For a local source, use its absolute checkout path. Preferences and API keys are not automatically removed; ask before deleting any user data.

Development checks from the checkout:

```sh
npm ci --ignore-scripts
npm run check
npm test
git diff --check
```

These use mocked audio/network boundaries and temporary test configurations, not live credentials. Node may print an experimental module-mocking warning. Keep the lockfile and check API compatibility when upgrading Pi dependencies.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Repository not found | Private GitHub access and credential helper; don't substitute upstream |
| Commands missing | `pi list`, whole checkout installed, `/reload`, and extension-load errors |
| Dictation disabled | `/dictate-info`; native binding conflict, malformed `keybindings.json`, unsupported Pi/raw input |
| Shortcut doesn't arrive | Windows/desktop, terminal or tmux interception; record another chord; external conflicts cannot be certified |
| Key changed but old key works | Save, then `/reload`; info distinguishes active and pending keys |
| Missing API key | Launch Pi from the shell with the privately entered environment variable |
| `rec` missing / exits | SoX and its audio backend; microphone permission/device and selected rate/channels |
| Flat meter in WSL | WSLg audio connectivity and Windows microphone permission; capture remains unverified until tested |
| No text after stop | Focused text field, provider access/settings/network, callback diversion; inspect notifications |
| No input focused at completion | Clipboard fallback is macOS-only; Linux/WSL must not assume the transcript was copied |
| Settings won't save | Invalid combination/file, stale save, or lock; preserve files and investigate before removing anything |

Detailed behavior, privacy limits, and official Deepgram API links are in [README.md](README.md).
