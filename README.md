# TNoteTaker (prototype)

Live lecture transcription on your own machine. Whisper `large-v3-turbo` (quantized q5_0) runs locally through [whisper.cpp](https://github.com/ggml-org/whisper.cpp), and the transcript appears in an Electron window as you talk. Grey text is a preview that gets corrected; it turns solid once the speaker pauses.

Notes, diagrams and formats aren't built yet. This only covers the speech-to-text step.

## Run it (Windows)

```
npm install
npm run setup
npm start
```

`npm run setup` downloads whisper.cpp v1.9.5 into `bin/` and the model (574 MB) into `models/`, and checks both checksums. It uses the NVIDIA GPU build if it finds an NVIDIA card, otherwise the CPU build. Force one with `npm run setup -- --cpu` or `npm run setup -- --cuda`.

Run `npm start` from your own terminal. If Windows blocks the mic, check Settings → Privacy & security → Microphone → "Let desktop apps access your microphone".

## Run it (macOS)

```
brew install whisper-cpp
git clone https://github.com/daojohnny39/TNoteTaker.git
cd TNoteTaker
npm install
npm run setup
npm run mac-app
```

`npm run setup` downloads the model and records where Homebrew put `whisper-server`. `npm run mac-app` installs **TNoteTaker** in Applications, so you can open it from the Dock, Spotlight or Launchpad. `npm start` works too.

- **It runs the code in the clone.** The app is a renamed copy of Electron that loads the code from the folder you ran `npm run mac-app` in. Updates land there, so the app never needs rebuilding for code changes. Don't move or delete that folder.
- **Electron upgrades rebuild it.** If an update changes the Electron version, the app rebuilds itself on the next launch and starts again.
- **PATH:** apps opened from the Dock don't get your terminal's PATH. The app keeps the PATH of the terminal you built it from, so git, npm and Homebrew are found. Run `npm run mac-app` again if you move those tools.
- **Microphone:** macOS asks once, the first time you press **Start microphone**. If you said no, turn it back on in System Settings → Privacy & Security → Microphone.
- **Speed:** on Apple Silicon whisper.cpp uses the GPU (Metal). A 13 s clip took ~1.1 s per pass on an Apple Silicon MacBook.
- **Signing:** the app is signed only for this Mac (ad hoc, not notarized), which is fine for a copy you build yourself.

Linux: `npm run setup` fetches only the model. Build whisper.cpp yourself and put `whisper-server` on PATH.

## Options

- **Microphone:** press **Start microphone**. Pick another input from the dropdown.
- **Recording:** use **Open recording…** or drop an audio or video file on the window. It plays and transcribes in real time, the same as a live lecture.
- **From the command line:** `npm start -- --file lecture.mp3 --mute` transcribes a file at startup. `--mute` skips playback through the speakers.
- **Language:** English only, set by `LANGUAGE` in `src/main.js`.

## Updates

The app updates itself from the `main` branch on GitHub. It checks at launch, every minute, and when you switch back to its window. An update pulls the new code, runs `npm install` if `package.json` changed, and restarts the app. The footer shows the current version, and after a restart a banner lists what changed.

- **When nothing is on screen,** it installs the update by itself: not transcribing, empty transcript. So a push to `main` shows up within about a minute.
- **When there's a transcript,** the button in the top-right corner changes to **Update available** (hover it to see what changed) and waits for you. Clicking it asks first, because restarting clears the transcript. It also installs by itself once you press **Clear**. The button is locked while transcribing.
- It only fast-forwards. It won't update a copy that has uncommitted changes to tracked files, has commits on `main` that aren't on GitHub, or is on another branch. It says why instead.
- If `npm install` fails, the update is undone, so the code always matches the installed packages.
- Git does the download, so it uses your normal git sign-in for the private repo. It never opens a sign-in prompt; if git can't reach GitHub, the button's tooltip says so.
- If an update changes `scripts/setup.mjs` (a new whisper.cpp build or model), run `npm run setup` yourself.

## How it works

- `src/main.js` starts `whisper-server` on a random localhost port and keeps the model loaded. It forwards audio from the window to the server.
- `src/renderer/app.js` captures audio at 16 kHz in 100 ms frames.
  - While someone talks, it re-transcribes the current utterance every 0.5 s and shows the preview.
  - After 0.7 s of quiet, or 15 s of continuous talk, it makes a final pass, commits the text and drops that audio.
  - The last ~200 characters of committed text go to Whisper as a prompt, which keeps spelling and style consistent.
- Silence never reaches Whisper, because Whisper tends to invent text when given silence.
- `src/updater.js` handles updates: `git fetch`, then `git merge --ff-only origin/main`, then `npm install --no-save` when the packages changed.

## Measured speed (Nov 18, 2026, 72 s test lecture)

| Hardware | Time per pass | Text behind live |
|---|---|---|
| RTX 5070 (CUDA build) | ~0.1 s | 0–0.6 s |
| Ryzen 7 7800X3D, 8 threads (CPU build) | ~6 s | 7–14 s |

Each pass costs about the same no matter how much audio it covers. Turbo keeps the full large-v3 encoder, which always processes a padded 30 s window. Shrinking that window (`audio_ctx`) makes turbo output garbage, so that shortcut doesn't work.

What this means: on a CPU-only laptop, turbo runs far behind live. Those machines need a smaller model (e.g. `small`), Parakeet (the whisper.cpp release now includes `parakeet-cli`), or cloud speech-to-text.
