# TNoteTaker (prototype)

Live lecture transcription on your own machine. Whisper `large-v3-turbo` (quantized q5_0) runs locally through [whisper.cpp](https://github.com/ggml-org/whisper.cpp), and the transcript appears in an Electron window as you talk. Grey text is a preview that gets corrected; it turns solid once the speaker pauses.

It also tells voices apart. It keeps the instructor and questions about the lecture, and folds away side talk such as students chatting or a phone call.

Notes, diagrams and formats aren't built yet. So far it covers the speech-to-text step, and signing in to the Claude or ChatGPT account that will write the notes.

Everyone signs in to a TNoteTaker account the first time they open it (Google, or email and password). The account links your computers: a laptop in class can send the audio to a desktop at home, which runs Whisper and sends the text back.

## Run it (Windows)

```
npm install
npm run setup
npm start
```

`npm run setup` downloads whisper.cpp v1.9.5 into `bin/`, and the Whisper model (574 MB) and the voice model (40 MB) into `models/`, and checks their checksums. It uses the NVIDIA GPU build if it finds an NVIDIA card, otherwise the CPU build. Force one with `npm run setup -- --cpu` or `npm run setup -- --cuda`.

Run `npm start` from your own terminal. If Windows blocks the mic, check Settings → Privacy & security → Microphone → "Let desktop apps access your microphone".

### Setting up a new contributor (Windows)

`scripts/Setup-TNoteTaker.cmd` sets up a Windows PC from nothing. The repo is private, so send them the file directly (Gmail blocks `.cmd` attachments; use Discord, Drive or a USB stick). They double-click it, pick a folder, and sign in to GitHub. It does the rest:

- **Uses what's already installed:** Git (found on PATH, in the registry, or from Scoop; it needs Git Credential Manager), Node.js 22.12+ (on PATH, the official installer, nvm-windows, Volta or Scoop) and the Visual C++ runtime whisper.cpp needs. It adds a found tool to PATH if the app wouldn't see it.
- **Installs only what's missing:** Git and Node.js LTS for their account (no admin), and the Visual C++ runtime (one Windows prompt to click Yes). A too-old Node.js is upgraded with whatever installed it instead of installed twice; upgrading an all-users install asks Windows for permission.
- **GitHub:** signs in through Git Credential Manager and accepts the invite to the repo. If they haven't been invited yet, it shows their GitHub username and waits while you add them under the repo's Settings → Collaborators.
- **Git name and email:** sets them if missing, using GitHub's private no-reply address.
- **Their branch:** clones the repo, creates `<github-username>-changes` from `main`, pushes it, and checks it out, so their app follows that branch.
- **The app:** runs `npm install` and `npm run setup`, adds TNoteTaker to the Start menu and desktop (it runs the clone's code, like `npm start`), and opens it.

Running it again is safe. It offers the copy it set up before, reuses its downloads (or copies the model and whisper.cpp build into a new folder), keeps installers from a run that stopped part-way, and continues from there. It stops instead of switching branches over uncommitted changes, and only warns (never pushes) when their branch has commits that aren't on GitHub. Don't run it as administrator. If Windows says "Windows protected your PC", click **More info → Run anyway**.

## Run it (macOS)

```
brew install whisper-cpp
git clone https://github.com/daojohnny39/TNoteTaker.git
cd TNoteTaker
npm install
npm run setup
npm run mac-app
```

`npm run setup` downloads the models and records where Homebrew put `whisper-server`. `npm run mac-app` installs **TNoteTaker** in Applications, so you can open it from the Dock, Spotlight or Launchpad. `npm start` works too.

- **It runs the code in the clone.** The app is a renamed copy of Electron that loads the code from the folder you ran `npm run mac-app` in. Updates land there, so the app never needs rebuilding for code changes. Don't move or delete that folder.
- **Electron upgrades rebuild it.** If an update changes the Electron version, the app rebuilds itself on the next launch and starts again.
- **PATH:** apps opened from the Dock don't get your terminal's PATH. The app keeps the PATH of the terminal you built it from, so git, npm and Homebrew are found. Run `npm run mac-app` again if you move those tools.
- **Microphone:** macOS asks once, the first time you press **Record**. If you said no, turn it back on in System Settings → Privacy & Security → Microphone.
- **Speed:** on Apple Silicon whisper.cpp uses the GPU (Metal). A 13 s clip took ~1.1 s per pass on an Apple Silicon MacBook.
- **Signing:** the app is signed only for this Mac (ad hoc, not notarized), which is fine for a copy you build yourself.

Linux: `npm run setup` fetches only the models. Build whisper.cpp yourself and put `whisper-server` on PATH.

## Using it

- **Microphone:** press **Record** at the bottom of the window, and **Stop** when the lecture ends. Pick another input in Settings → Microphone; the app remembers it.
- **Recording:** click the file button next to **Record**, or drop an audio or video file on the window. It plays and transcribes in real time, the same as a live lecture.
- **Following along:** new text keeps the view at the bottom. If you scroll up while it's transcribing, **Back to live** jumps back down.
- **Other voices:** the voice that talks the most is taken as the instructor (after about 20 s of speech). Until then everything shows as normal text. Other voices get a name tag (Voice 2, Voice 3 and so on) and an indent. A voice that later talks much more (a guest lecturer) takes over from then on; what the first instructor said stays.
  - **Kept:** a question or remark that uses the lecture's terms ("Does glycolysis need oxygen?"), or a question the instructor answers right away ("Will this be on the exam?" "Yes, …").
  - **Left out:** anything else, such as students chatting or a phone call. It folds down to its name tag; **Show** opens it. Grey text with "Checking…" is waiting to see if the instructor answers.
  - **Your call wins:** **Keep** or **Leave out** on any tag overrides the filter, even if that voice later turns out to be the instructor. Settings → Voices turns the filter off; voices are still tagged, but nothing is left out.
  - **Copy and save** leave out folded side talk and name the other kept voices (`Voice 4: …`).
  - **Limits:** when two people talk at once, or a similar voice cuts in without a pause, the words go to whoever is louder or talked first.
- **Listening back:** the app keeps the audio behind the transcript. Click a paragraph's timestamp to play the recording from there. The player next to **Record** pauses, resumes and seeks. The paragraph being played, and the sentence under the playhead, are highlighted, and the view follows along unless you've scrolled away. Playback is off while transcribing, since the microphone would hear the speakers.
- **Fixing the text:** click any solid text to edit it, while the lecture is going or after it ends. Grey text can't be edited yet: the preview, and new words for the moment they take to fade to solid.
  - **Enter** or **Esc** finishes. Ctrl/Cmd+Z undoes, even after you've moved on: it takes back the latest edit in any paragraph. Tab reaches each paragraph's text after its timestamp.
  - Editing the paragraph that's still being written ends it: what's said next starts a new paragraph.
  - While you edit, new text and playback don't scroll the view; **Back to live** jumps down when you're done.
  - Deleting all of a paragraph's words hides it (Ctrl/Cmd+Z brings it back). Pasted text loses its line breaks.
  - Copy and save include your edits. Corrections also go into Whisper's context, so a name or term you fix tends to come out right from then on.
- **Keeping the text and audio:** the buttons in the top-right corner copy the transcript, save it as a text file, save the recording as a WAV file, or clear both. Clearing can be undone for a few seconds, until you record again.
  - The recording is the audio Whisper heard: 16 kHz mono, about 115 MB an hour. It's held in memory only, so closing the app, clearing, or installing an update throws it away. Save it first if you want it.
  - For a transcribed file, the saved recording is that 16 kHz copy, not the original file.
- **Account:** the app opens on a sign-in screen until you sign in, once per computer. **Continue with Google** opens Google's page in your browser and comes back to the app by itself. Or use an email and password (**Create an account** the first time; it emails you a link to confirm). **Forgot your password?** emails a link that lets you choose a new one. Open the email links on the same computer, while the app is open. You stay signed in, offline too, until you click **Sign out** in Settings → Account.
- **Running Whisper on another computer:** Settings → Speech engine lists **This computer** and every other computer where TNoteTaker is open and signed in to the same account. Pick one, and Whisper runs there: this computer only records, so it stays cool and its battery lasts. The text shows up as fast as that computer can make it (0.1 s a pass on an RTX 5070, plus the trip over the network).
  - **Grayed out:** a computer that can't keep up with a live lecture. It needs a GPU (NVIDIA with 4 GB of memory, or a Mac with Apple silicon and 8 GB) and 8 GB of RAM. On a CPU, even a fast desktop chip falls 7–14 s behind (see Measured speed). A computer is also grayed out if TNoteTaker can't tell how much memory its GPU has, while its speech model is loading, if sharing is off there, or if it runs a version of TNoteTaker that can't talk to this one. The reason shows under its name.
  - **The other computer:** TNoteTaker has to be open there. **Let my other computers use this one** (on by default) lets them send it audio; while one does, it says so there and keeps that computer awake.
  - **If it drops out:** each pass goes to the other computer while it's connected and to this one otherwise, so the lecture keeps going on this computer and switches back when the other one returns. If this computer can't run Whisper either, transcription stops with a message.
  - **The connection:** the two computers connect directly (WebRTC, encrypted), on the same network, over a VPN such as Tailscale, or across the internet when the networks allow it. Some campus networks block direct connections; there's no relay server yet, so then it stays on this computer. The audio never goes through TNoteTaker's servers.
  - **Testing on one computer:** start a second copy with its own data folder, e.g. `set TNT_USER_DATA=%TEMP%\tnt-second` then `npm start`. Each copy is a separate computer to the account.
- **Settings:** the gear in the top-right corner, or Cmd/Ctrl+,. It has your account, the theme (System, Light or Dark), performance stats (pass speed and text lag), the microphone, which computer runs Whisper, updates and the speech engine details. Settings are saved in `preferences.json` in the app's user-data folder, not in the clone.
  - **Simple and advanced:** Settings open in a simple view that leaves out the technical parts and words. **Advanced settings**, the switch pinned at the bottom, shows everything: performance stats (they only show under the record button while it's on), the speech model and each computer's GPU, Whisper's and git's own error messages, the update branch, and Claude's other ways to sign in (Console and SSO). Clicking the branch badge turns it on.
- **From the command line:** `npm start -- --file lecture.mp3 --mute` transcribes a file at startup. `--mute` skips playback through the speakers.
- **Language:** English only, set by `LANGUAGE` in `src/main.js`.
- **AI accounts:** Settings → AI accounts signs in to Claude (notes by Claude Haiku 5.5) or ChatGPT (notes by GPT-6 Luna), on your own plan. **Sign in** opens Claude's or OpenAI's sign-in page in your browser; approve there and the card shows the account. **Test** sends the model one short request and shows its answer and how long it took.
  - **Nothing to install:** `npm install` brings the official Claude Code and Codex programs (`@anthropic-ai/claude-code`, `@openai/codex`), and the app runs them unmodified. You don't need your own copy, and an existing copy is left alone.
  - **Separate sign-in:** the app keeps its sign-ins in `ai/` in its user-data folder, apart from any Claude Code or Codex you use. Your own settings, hooks and CLAUDE.md or AGENTS.md files don't reach the notes.
  - **Other ways to sign in (Claude):** with **Advanced settings** on, the card also offers an Anthropic Console account (billed by API use) or your organization's SSO, the same choices Claude Code itself has. The simple view shows only **Sign in**, for a Claude plan.
  - **The page didn't open:** click **Open the sign-in page**. For Claude, that page shows a code at the end: paste it into the box on the card.
  - **Plan limits:** this counts as app (programmatic) use of your plan. Anthropic bills that from a separate monthly credit, which you may need to claim on claude.ai; OpenAI counts it like Codex use.

## Accounts (Supabase)

The accounts live in the Supabase project `xufczihkbomoddxueizz` (free plan, organization "daojohnny39's Org", signed in with the daojohnny39 GitHub account). The app needs only its URL and publishable key, which are public and committed in `src/account-config.json`.

- **Google sign-in** uses the OAuth client "TNoteTaker (Supabase)" in the Google Cloud project `tnotetaker` (daojohnny39@gmail.com). Its secret is stored only in Supabase (Authentication → Sign In / Providers → Google).
  - **Testing mode:** the Google app is in Testing, so only its test users can sign in with Google (Google Auth Platform → Audience → Test users; up to 100). daojohnny39@gmail.com is on the list. Anyone else can use email and password. Publishing it for everyone needs a public home page and privacy policy for TNoteTaker (Google Auth Platform → Branding).
- **Email:** sign-ups confirm their email. Supabase's built-in email service only sends to the project's team members and a few emails an hour, so other people's confirmation and reset emails need a real SMTP service first (Authentication → Emails → SMTP Settings).
- **Settings:** Site URL `http://127.0.0.1`, redirect URLs `http://127.0.0.1:*/auth/callback` and `http://localhost:*/auth/callback`, passwords of at least 8 characters, Realtime limited to private channels.
- **A new project** needs the same settings, plus `supabase/setup.sql` run once in its SQL editor.
- **Free plan:** Supabase pauses a free project after a week without use. Restore it from the dashboard.

## Updates

The app updates itself from GitHub, but only when you say so. It follows `main` unless you pick a test branch in Settings (below). It checks at launch, every minute, and when you switch back to its window. When there's something new, an **Update available** button appears in the top-right corner (hover it to see what changed). To check by hand, use **Check now** in Settings → Updates, which also shows the last check's result.

- **Installing takes two clicks.** Click **Update available**, then confirm. The confirmation lists the changes and warns if restarting would clear a transcript. Nothing installs without it.
- **What an update does:** pulls the new code, runs `npm install` if `package.json` changed, and restarts the app. Settings → Updates shows the current version, and after the restart a banner lists what changed.
- The button is locked while transcribing.
- It only fast-forwards. It won't update a copy that has uncommitted changes to tracked files or commits that aren't on GitHub. It says why instead.
- If `npm install` fails, the update is undone, so the code always matches the installed packages.
- Git does the download, so it uses your normal git sign-in for the private repo. It never opens a sign-in prompt; if git can't reach GitHub, the button's tooltip says so.
- If an update changes `scripts/setup.mjs` (a new whisper.cpp build or model), run `npm run setup` yourself.

### Testing a branch

To try changes before they reach `main`, push them to a branch, then switch a copy of the app to it:

1. Push the branch to GitHub.
2. In the app, click the gear in the top-right corner (or press Cmd/Ctrl+,) to open **Settings**, or click the branch badge.
3. Turn on **Advanced settings** at the bottom of Settings (the branch badge turns it on for you). Under **Update branch**, pick the branch and click **Switch to …**, then confirm. The app checks out the branch, runs `npm install` if the packages differ, and restarts.

While a copy follows a test branch, a yellow badge with the branch name sits next to the title, and **Update available** installs new commits from that branch. When you're done, switch back to `main` the same way. If the branch gets deleted on GitHub (for example after merging it), a **Switch to main** button appears in the top-right corner.

- **The app follows the branch the clone is on.** Checking out a branch with git does the same thing as switching in Settings.
- **Switching is refused** if the copy has uncommitted changes, or if its local copy of that branch has commits that aren't on GitHub.
- **Force-pushed branches don't update.** Updates only fast-forward, so after a force-push the copy reports commits that aren't on GitHub. Fix it in the clone with `git reset --hard origin/<branch>`.
- **A branch that breaks startup** leaves no Settings to switch back with. In the clone, run `git checkout main` and open the app again.

## How it works

- `src/main.js` starts `whisper-server` on a random localhost port and keeps the model loaded. It forwards audio from the window to the server.
- `src/renderer/app.js` captures audio at 16 kHz in 100 ms frames.
  - While someone talks, it re-transcribes the current utterance every 0.5 s and shows the preview.
  - After 0.7 s of quiet, or 15 s of continuous talk, it makes a final pass, commits the text and drops that audio.
  - The last ~200 characters of committed text go to Whisper as a prompt, which keeps spelling and style consistent.
- Silence never reaches Whisper, because Whisper tends to invent text when given silence.
- `src/renderer/recording.js` keeps every frame the transcriber receives as 16-bit PCM in one-minute blocks, so a timestamp in the transcript is also a position in the recording. Playback schedules 10 s Web Audio buffers back to back, 30 s ahead. Saving streams the blocks to the main process, and `src/wav.js` writes them to a temporary file that replaces the target only once every sample is in.
- Voices: `src/voice-worker.js` runs in its own utility process and turns speech into voice prints (speaker embeddings) with NVIDIA's TitaNet small model through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx). `app.js` takes a print of every finished utterance, and also every 0.5 s while someone talks: when the last 2 s sound unlike the 3 s before them twice in a row, a new voice came in without a pause, and the utterance is cut where the voice changed. `src/renderer/voices.js` groups prints into voices, picks the instructor, and decides what's kept (no DOM, so `npm test` covers it).
  - **Windows quirk:** Windows 11 ships an older `onnxruntime.dll` in System32 that Windows loads instead of the one sherpa-onnx brings, and the mismatch ends the process. The worker loads the right one by full path first, through [koffi](https://koffi.dev).
  - **Without the voice model** (or if it crashes or stops responding for 5 s), every voice is kept, as before. Settings → Voices says why.
- `src/account.js` is the TNoteTaker account, run by Supabase (project in `src/account-config.json`; `TNT_SUPABASE_URL` and `TNT_SUPABASE_KEY` override it). Google sign-in and the links in Supabase's emails open in the browser and come back to a page the app serves on `127.0.0.1` at a random port, only while it waits (loopback redirect with PKCE). The session is saved in `account/session.bin` in the user-data folder, encrypted with Electron's `safeStorage` where the system has a keystore.
- `src/devices.js` finds your other computers. Each copy joins the account's private Realtime channel, `devices:<user id>`, and says through Presence that it's open, whether it shares Whisper, and its hardware (`src/specs.js` reads the GPU from whisper.cpp's log, or `nvidia-smi`). `src/specs.js` also decides which computers are grayed out. The channel also carries the few messages that connect two copies. Only the account itself can join it: `supabase/setup.sql` has the policies, and the project allows private channels only.
- `src/renderer/remote.js` connects two copies directly over a WebRTC data channel, using Google's and Cloudflare's public STUN servers. The computer that records sends 16-bit audio and gets text back; each pass sends only the audio the other computer doesn't have yet (about 32 KB/s while someone talks), since previews re-transcribe the growing utterance. The other computer runs each pass through its own `whisper-server`. Chromium normally hides a computer's own addresses behind mDNS names; the app turns that off (`WebRtcHideLocalIpsWithMdns`) so copies can also connect over Tailscale.
- `src/ai.js` handles the AI accounts. It runs the Claude Code and Codex binaries from `node_modules` with their own data folders (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`): `claude auth login|status|logout` and `codex login|login status|logout` for the account, and one request per prompt (`claude -p --safe-mode --tools ""` with Haiku 5.5, `codex exec` with GPT-6 Luna). The app never reads the credentials; each program keeps its own (Claude Code uses the Keychain on macOS).
- `src/updater.js` handles updates and branch switches: `git fetch`, then `git merge --ff-only origin/<branch>` (or `git checkout -B <branch> origin/<branch>` for a switch), then `npm install --no-save` when the packages changed.

## Measured speed (Nov 18, 2026, 72 s test lecture)

| Hardware | Time per pass | Text behind live |
|---|---|---|
| RTX 5070 (CUDA build) | ~0.1 s | 0–0.6 s |
| Ryzen 7 7800X3D, 8 threads (CPU build) | ~6 s | 7–14 s |

Each pass costs about the same no matter how much audio it covers. Turbo keeps the full large-v3 encoder, which always processes a padded 30 s window. Shrinking that window (`audio_ctx`) makes turbo output garbage, so that shortcut doesn't work.

What this means: on a CPU-only laptop, turbo runs far behind live. Those machines need a smaller model (e.g. `small`), Parakeet (the whisper.cpp release now includes `parakeet-cli`), or cloud speech-to-text.
