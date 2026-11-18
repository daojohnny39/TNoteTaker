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

macOS and Linux: `npm run setup` fetches only the model. Install `whisper-server` yourself (macOS: `brew install whisper-cpp`) and make sure it's on PATH.

## Options

- **Microphone:** press **Start microphone**. Pick another input from the dropdown.
- **Recording:** use **Open recording…** or drop an audio or video file on the window. It plays and transcribes in real time, the same as a live lecture.
- **From the command line:** `npm start -- --file lecture.mp3 --mute` transcribes a file at startup. `--mute` skips playback through the speakers.
- **Language:** English only, set by `LANGUAGE` in `src/main.js`.

## How it works

- `src/main.js` starts `whisper-server` on a random localhost port and keeps the model loaded. It forwards audio from the window to the server.
- `src/renderer/app.js` captures audio at 16 kHz in 100 ms frames.
  - While someone talks, it re-transcribes the current utterance every 0.5 s and shows the preview.
  - After 0.7 s of quiet, or 15 s of continuous talk, it makes a final pass, commits the text and drops that audio.
  - The last ~200 characters of committed text go to Whisper as a prompt, which keeps spelling and style consistent.
- Silence never reaches Whisper, because Whisper tends to invent text when given silence.

## Measured speed (Nov 18, 2026, 72 s test lecture)

| Hardware | Time per pass | Text behind live |
|---|---|---|
| RTX 5070 (CUDA build) | ~0.1 s | 0–0.6 s |
| Ryzen 7 7800X3D, 8 threads (CPU build) | ~6 s | 7–14 s |

Each pass costs about the same no matter how much audio it covers. Turbo keeps the full large-v3 encoder, which always processes a padded 30 s window. Shrinking that window (`audio_ctx`) makes turbo output garbage, so that shortcut doesn't work.

What this means: on a CPU-only laptop, turbo runs far behind live. Those machines need a smaller model (e.g. `small`), Parakeet (the whisper.cpp release now includes `parakeet-cli`), or cloud speech-to-text.
