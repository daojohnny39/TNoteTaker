# TNoteTaker (prototype)

Live lecture transcription on your own machine. Whisper `large-v3-turbo` (quantized q5_0) runs locally through [whisper.cpp](https://github.com/ggml-org/whisper.cpp), and the transcript appears in an Electron window as you talk. Grey text is a preview that gets corrected; it turns solid once the speaker pauses.

It also tells voices apart. It keeps the instructor and questions about the lecture, and folds away side talk such as students chatting or a phone call.

It also takes the notes. Every few sentences, a fast model on your own Claude or ChatGPT plan turns the newest part of the transcript into notes, and they're written in on a page next to the transcript, as if someone were writing them: summaries, definitions, steps, formulas, diagrams, charts, tables and code, in sections that follow the lecture's topics. You can edit any note, ask the AI to redo it, or move it around.

Everyone signs in to a TNoteTaker account the first time they open it (Google, or email and password). The account keeps every lecture's transcript and notes, saved as you go, so they're on each computer you sign in to. It also links your computers: a laptop in class can send the audio to a desktop at home, which runs Whisper and sends the text back.

## Install it (Windows and macOS)

Give people the installer for their computer. It installs the latest version (GitHub's `main` branch):

- **Windows: `TNoteTaker-Setup.exe`.** Double-click it and click through the wizard (Next, Install, Finish). It installs for that Windows account only. Windows may ask once for a Yes (to install the Visual C++ runtime), which on an account that isn't an administrator takes an administrator's password.
- **macOS: `TNoteTaker-Setup.dmg`** (macOS 13 Ventura or later). Open it and double-click **Install TNoteTaker**, which opens a window with an Install button.

**Getting them:** GitHub builds both whenever the installer changes on `main` (`.github/workflows/installers.yml`) and puts them on the [Installers release](https://github.com/daojohnny39/TNoteTaker/releases/tag/installers). The repo is private, so only collaborators can download them there. Send the file to anyone else directly (Discord, Drive or a USB stick). To build one yourself, run `npm run installer`; it puts the installer for the computer you're on in `dist/`. Windows needs [Inno Setup 7](https://jrsoftware.org/isdl.php) for that, and a Mac needs Xcode's command line tools.

**Always the latest version:** these are online installers, like Chrome's. They hold no copy of the app. They clone `main` as it is when they run, then carry on with that version's own install script if it differs from theirs, so they also get whatever `main` needs by then (a newer Node.js, say). An installer from months ago still installs the newest version, and it only needs rebuilding when the installer itself changes. After that, the app follows `main` and updates itself (see Updates).

**The first time it opens:** neither installer is signed (that takes a paid Apple developer account or a Windows code-signing certificate), so the computer asks first.

- **Windows** says "Windows protected your PC": click **More info → Run anyway**.
- **macOS** won't open Install TNoteTaker the first time, because it isn't from an identified developer. Close that message (not Move to Trash), open **System Settings → Privacy & Security**, scroll down to the message about Install TNoteTaker, and click **Open Anyway** (type the Mac's password if it asks). If macOS asks once more, click **Open** or **Open Anyway**. The dmg has a "How to open" note with these steps.

**GitHub access first:** the repo is private, so whoever installs needs a GitHub account that's a collaborator (Settings → Collaborators on GitHub). The installer signs them in and accepts the invite. If they haven't been invited yet, it shows their GitHub username and waits while you add them.

- **Collaborators can also push,** to `main` too: a personal repo has no read-only role. Invite only people you trust with that. Moving the repo to a (free) GitHub organization would allow read-only access.

**What they do:** pick a folder for the app (an earlier copy is offered first), install whatever's missing, sign in to GitHub, clone `main` (or bring an existing copy up to date), run `npm install` and `npm run setup`, then add the app. The progress page shows each step, with the full output under Details and a **Stop** button. The last page opens TNoteTaker.

- **Windows:** TNoteTaker goes in the Start menu and on the desktop. Everything else matches the contributor setup below (Git, Node.js and the Visual C++ runtime, for this Windows account only). **Settings → Apps** lists TNoteTaker. Uninstalling it removes the shortcuts and offers to delete its folder; sign-in and settings stay.
- **macOS:** TNoteTaker goes in Applications, the same app `npm run mac-app` builds. Homebrew installs what's missing: Apple's command line tools (git), Node.js, whisper.cpp, and GitHub CLI for the sign-in if git can't reach GitHub already. The window shows a one-time code to enter on GitHub's page. If Homebrew itself is missing, installing it needs an administrator account and asks for the Mac's password in the installer's window. Homebrew no longer installs on Intel Macs, so an Intel Mac needs Homebrew (or those tools) already; the installer says so on its first page. Homebrew fully supports only Apple silicon with macOS 15 or later; on older macOS it may build things from source (slow) or fail, and the installer warns first. To uninstall, drag TNoteTaker from Applications to the Trash and delete its folder.

**Running it again** is safe. It brings the copy up to date and reuses its downloads. A copy that follows another branch gets a question before it's switched to `main`. A copy with uncommitted changes, or commits that aren't on GitHub, is left as it is, with a warning. A run that was stopped picks up where it left off.

**If something goes wrong,** the last page says why. The full log is in `%LOCALAPPDATA%\TNoteTaker-setup\setup-log.txt` (Windows) or `~/Library/Application Support/TNoteTaker-setup/installer-log.txt` (macOS).

**How they're built:** each installer is a window around a script that does the work: `scripts/Install-TNoteTaker.cmd` on Windows (the wizard is `installer/windows/TNoteTaker.iss`, made with Inno Setup) and `scripts/Install-TNoteTaker.command` on macOS (the window is `installer/mac/InstallTNoteTaker.swift`). The window runs its script with `TNT_SETUP_GUI=1` and the folder picked, and the script reports its steps, warnings and questions in lines that start with `::tnt ` (listed at the top of each script). An old installer hands over to `main`'s copy of the script, so keep those lines working the same way.

- **The scripts on their own** work too, without the window. On Windows, double-click `Install-TNoteTaker.cmd`. On a Mac, open Terminal, type `bash ` (with a space), drag `Install-TNoteTaker.command` into the window, and press Return. Send them from a clone, not GitHub's raw download: batch files need Windows line endings, which `.gitattributes` gives the `.cmd` in a clone.

**Scripted runs and tests:** set `TNT_SETUP_FOLDER` (the folder for the code) and `TNT_SETUP_UNATTENDED=1`. The script then shows no dialogs and never waits for an answer. It stops where it would have asked something, doesn't remember the folder for next time, and doesn't open the app.

- `TNT_SETUP_SHORTCUT_DIR` (Windows) or `TNT_SETUP_APP_DIR` (macOS) puts the shortcut or TNoteTaker.app in that folder, so a test leaves the real ones alone.
- `TNT_SETUP_NO_HANDOFF=1` runs the script to the end instead of `main`'s copy, for testing changes to it.
- The wizard passes these on. `TNoteTaker-Setup.exe /VERYSILENT /DIR=<folder>` installs without its pages, but the script still asks its questions and shows the GitHub sign-in unless `TNT_SETUP_UNATTENDED=1` is set too. The Mac app has a test mode, described at the top of `InstallTNoteTaker.swift`.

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

`Install-TNoteTaker.cmd`, the script `TNoteTaker-Setup.exe` runs, is this same script with `$Role = 'user'`, which skips the branch and the git identity and follows `main` instead. Edit `Setup-TNoteTaker.cmd`, then run `node scripts/make-installers.mjs` to rewrite `Install-TNoteTaker.cmd` from it. `npm test` fails if the two don't match.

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

- **Your lectures (the home screen):** the app opens on a list of every lecture saved to your account, newest first: this week's, then one group per month. Each card shows the lecture's name, when it was, how long it ran, how many notes it has, its notes' section headings and its size. Click a card to open the lecture, transcript and notes as you left them. **New** in the bottom-right corner (or Ctrl/Cmd+N, from either screen) starts a lecture.
  - **Back:** **‹ Lectures** in the top-left corner of a lecture returns to the list. While it's still recording or transcribing a file, it asks first, and stops.
  - **Saving:** a lecture saves itself a few seconds after each change, while it's recorded too, and again when you leave it or close the app. Next to its name, **Saved** means it's in your account and **Saving…** that it's on this computer and on its way there. **Saved on this computer** means it's waiting: offline, or the account is full. It goes up on its own once it can. Nothing is lost offline; each computer keeps its own copy as well. If a save fails (a full disk, say), it's tried again, and the lecture stays open rather than being put away unsaved.
  - **Going on with a lecture:** press Record in a lecture you opened from the list, and it carries on where it ended: new words come after the old ones, timed from there.
  - **Renaming:** click the name in the top bar, or the pencil on a card. A lecture is named after its file, or when it began, until you rename it.
  - **Deleting:** the trash can on a card, or in a lecture's top bar. The card goes at once, and **Undo** in the message at the bottom brings it back for 8 seconds.
  - **Search:** with five or more lectures, the box above the list finds them by name, section headings or date.
  - **Storage:** the bar at the top right (and in Settings → Account) shows how much of the account's 50 MB is used, and roughly how many more hours of lectures fit. A saved hour takes about 30–60 KB, so that's several hundred hours. It turns amber at 80% and red at 95%. A full account keeps saving lectures on this computer only, and says so, until you delete some.
  - **Other computers:** a lecture saved on one computer shows up on the others the next time their home screen opens (or the window comes back to the front). The first time one is opened there, it downloads. A lecture open here that's changed on another computer switches to the new version by itself, unless something here isn't saved yet (or its recording would be lost: then a message offers **Show changes**). If both computers change the same lecture, neither change is lost: this computer's version is saved as a lecture of its own, "… (this computer's copy)". A lecture deleted on another computer while it's open here stays open, and is saved again if it's changed.
  - **What's not saved:** the recording. Starting another lecture asks first if the recording on screen wasn't saved to a file. See Keeping the text and audio below.
- **Microphone:** press **Record** at the bottom of the window, and **Stop** when the lecture ends. Pick another input in Settings → Microphone; the app remembers it.
- **Recording:** click the upload button next to **Record**, or drop an audio or video file on the window. It plays and transcribes in real time, the same as a live lecture.
- **A transcript file:** the same button, or a drop, also opens a `.txt` transcript: one saved by TNoteTaker (`[mm:ss]` paragraphs) or any text (paragraphs split at blank lines, with times guessed). It opens as a new lecture (the one on screen is saved first), and notes are made from it, a chunk at a time. A recording opens as a new lecture too. There's no recording behind it, so its timestamps don't play anything.
- **The layout:** the transcript is the column on the left and the notes page fills the rest. Drag the line between them to change the width; the button at the top left hides or shows the transcript. In a narrow window the transcript slides over the notes instead and starts hidden. The top bar names the lecture on screen, with **‹ Lectures** to go back. The recording controls float at the bottom of the window. While it transcribes, a line under the newest words says **Listening…** (or **Transcribing…** for a file), with bars for the input level.
- **Following along:** new text keeps the view at the bottom. If you scroll up while it's transcribing, **Back to live** jumps back down.
- **Other voices:** the voice that talks the most is taken as the instructor (after about 20 s of speech). Until then everything shows as normal text. Other voices are students: they get a name tag next to the time (Student 1, Student 2 and so on, numbered in the order their tags first show up), and their words sit in a shaded bubble, so the lecture reads as the main thread. A voice that later talks much more (a guest lecturer) takes over from then on. What the first instructor said stays, but after that they're tagged and filtered like a student, since the app can't tell them from a student who talked first and was briefly taken for the instructor. A tag's number can change when two voices turn out to be one person, or when a voice takes over.
  - **Kept:** a question or remark that uses the lecture's terms ("Does glycolysis need oxygen?"), or a question the instructor answers right away ("Will this be on the exam?" "Yes, …").
  - **Left out:** anything else, such as students chatting or a phone call. It folds down to its name tag; **Show** opens it. Grey text with "Checking…" is waiting to see if the instructor answers.
  - **Your call wins:** **Keep** or **Leave out** on any tag overrides the filter, even if that voice later turns out to be the instructor. Settings → Voices turns the filter off; voices are still tagged, but nothing is left out.
  - **Copy and save** leave out folded side talk and name the other kept voices (`Student 2: …`). Older saved transcripts, tagged `Voice 4: …`, still open.
  - **Limits:** when two people talk at once, or a similar voice cuts in without a pause, the words go to whoever is louder or talked first.
- **Listening back:** the app keeps the audio behind the transcript. Click a paragraph's timestamp to play the recording from there. The player next to **Record** pauses, resumes and seeks. The paragraph being played, and the sentence under the playhead, are highlighted, and the view follows along unless you've scrolled away. Playback is off while transcribing, since the microphone would hear the speakers.
- **Fixing the text:** click any solid text to edit it, while the lecture is going or after it ends. Grey text can't be edited yet: the preview, and new words for the moment they take to fade to solid.
  - **Enter** or **Esc** finishes. Ctrl/Cmd+Z undoes, even after you've moved on: it takes back the latest edit in any paragraph. Tab reaches each paragraph's text after its timestamp.
  - Editing the paragraph that's still being written ends it: what's said next starts a new paragraph.
  - While you edit, new text and playback don't scroll the view; **Back to live** jumps down when you're done.
  - Deleting all of a paragraph's words hides it (Ctrl/Cmd+Z brings it back). Pasted text loses its line breaks.
  - Copy and save include your edits. Corrections also go into Whisper's context, so a name or term you fix tends to come out right from then on.
- **Keeping the text and audio:** the transcript and notes save to your account by themselves (see Your lectures). The buttons above the transcript copy it, save it as a text file, or save the recording as a WAV file.
  - The recording is the audio Whisper heard: 16 kHz mono, about 115 MB an hour, too big for the account. It's held in memory only, so it stays while the lecture is the one on screen (going back to the list and opening it again keeps it), and it's thrown away when another lecture opens, a new one starts, the app closes or an update installs. Save it first if you want it. A lecture opened from the list has no recording, so its timestamps don't play anything.
  - For a transcribed file, the saved recording is that 16 kHz copy, not the original file.
- **Account:** the app opens on a sign-in screen until you sign in, once per computer. **Continue with Google** opens Google's page in your browser and comes back to the app by itself. Or use an email and password (**Create an account** the first time; it emails you a link to confirm). **Forgot your password?** emails a link that lets you choose a new one. Open the email links on the same computer, while the app is open. You stay signed in, offline too, until you click **Sign out** in Settings → Account.
- **Running Whisper on another computer:** Settings → Speech engine lists **This computer** and every other computer where TNoteTaker is open and signed in to the same account. Pick one, and Whisper runs there: this computer only records, so it stays cool and its battery lasts. The text shows up as fast as that computer can make it (0.1 s a pass on an RTX 5070, plus the trip over the network).
  - **Grayed out:** a computer that can't keep up with a live lecture. It needs a GPU (NVIDIA with 4 GB of memory, or a Mac with Apple silicon and 8 GB) and 8 GB of RAM. On a CPU, even a fast desktop chip falls 7–14 s behind (see Measured speed). A computer is also grayed out if TNoteTaker can't tell how much memory its GPU has, while its speech model is loading, if sharing is off there, or if it runs a version of TNoteTaker that can't talk to this one. The reason shows under its name.
  - **The other computer:** TNoteTaker has to be open there. **Let my other computers use this one** (on by default) lets them send it audio; while one does, it says so there and keeps that computer awake.
  - **If it drops out:** each pass goes to the other computer while it's connected and to this one otherwise, so the lecture keeps going on this computer and switches back when the other one returns. If this computer can't run Whisper either, transcription stops with a message.
  - **The connection:** the two computers connect directly (WebRTC, encrypted), on the same network, over a VPN such as Tailscale, or across the internet when the networks allow it. Some campus networks block direct connections; there's no relay server yet, so then it stays on this computer. The audio never goes through TNoteTaker's servers.
  - **Testing on one computer:** start a second copy with its own data folder, e.g. `set TNT_USER_DATA=%TEMP%\tnt-second` then `npm start`. Each copy is a separate computer to the account.
- **Settings:** the gear in the top-right corner, or Cmd/Ctrl+,. It has your account, the theme (System, Light or Dark), the notes font, performance stats (pass speed and text lag), the microphone, which computer runs Whisper, updates and the speech engine details. Settings are saved in `preferences.json` in the app's user-data folder, not in the clone.
  - **Simple and advanced:** Settings open in a simple view that leaves out the technical parts and words. **Advanced settings**, the switch pinned at the bottom, shows everything: performance stats (they only show under the record button while it's on), the speech model and each computer's GPU, Whisper's and git's own error messages, the update branch, and Claude's other ways to sign in (Console and SSO). Clicking the branch badge turns it on.
- **From the command line:** `npm start -- --file lecture.mp3 --mute` transcribes a file at startup. `--mute` skips playback through the speakers. `--file lecture.txt` opens a transcript instead.
- **Language:** English only, set by `LANGUAGE` in `src/main.js`.
- **Notes:** with an AI account signed in, notes are drawn on the page right of the transcript while the lecture goes.
  - **When:** the kept transcript (no side talk) goes to the model about every five sentences, or after a long one, after 14 s of quiet, or when the lecture stops. One request at a time; whatever's said meanwhile goes in the next one. The model sees an outline of the notes so far and the last bit of transcript, so it continues notes instead of repeating them, and it fixes words Whisper misheard.
  - **What:** for each idea the model picks a format: a summary, a definition (on a shaded card), steps, a formula (written out, on a shaded card), a diagram (laid out by the app, like a flowchart), a chart (bars, a line or a pie, from numbers the instructor gives), a table, code, an example, a tip (labeled in red) or a student's question and its answer. It's asked to draw whenever an idea has a shape (a process, a cycle, states, a timeline, a hierarchy, a comparison, two ways of doing one job), to draw a term explained stage by stage as a diagram with its meaning written under it, and to keep text for one-line terms, tips and loose facts, in summaries of 1 to 3 short bullets. When what comes next shows that a text note it just wrote was a process, a structure or a comparison, it can redraw that note as a drawing where the note was (at the left margin, below what's beside it, if it's wider than a column). Only a summary, definition or example note is replaced, and only one in the current section that the model was sent whole in its outline, whose title shares a word with the drawing's, and that the student hasn't touched (no step to undo or redo, not moved, resized, selected or open). Undo ("Redrawn by AI", which is then the next step Undo takes back) brings the old note back without clearing Redo. Otherwise the drawing is a note of its own, next to the text note. The model rarely redraws: in tests, about 1 reply in 120. When the lecture moves to a new topic, it starts a section with a heading. It can also add to a note it already wrote: bullets, rows to a table (or a blank cell filled in; rows for a note without a table start one), or boxes and arrows to a diagram, drawn in place without redrawing the rest. What won't fit (an arrow label that's too long, an arrow to a box the diagram doesn't have, a row past a table's 20 or wider than its 8 columns) is written under it instead of dropped. An addition whose note was deleted meanwhile becomes a note of its own.
  - **Drawing:** a pencil writes each note in: words left to right, boxes and arrows stroke by stroke. A note takes a few seconds at most, and the pencil writes faster when notes are waiting. The page follows the pencil unless you scroll away; **Follow the notes** jumps back. With Reduce motion on (system setting), notes appear at once.
  - **Changing a note:** click it for its toolbar. Under the pointer, a note also shows two small buttons in its top-right corner: one opens the toolbar at **Rewrite**, and the other is a handle to drag it by.
    - **Edit**, or double-click the note: type in it right there, with the cursor where you double-clicked (Bold, Highlight, bullets and numbered lists in the bar above it; Highlight on words that are already highlighted takes it off). While a note is open, Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z (and the arrows above the page) undo and redo inside it, highlights included; once there's nothing left to undo or redo in it, Undo closes it. On a diagram, double-click a box or an arrow's label to retype just that; on a chart, a value or a label. Anywhere else on a diagram, chart or formula opens a small form with each box, arrow, value or formula as a field.
    - **Rewrite** has the AI change the note: type what you want ("shorter", "add the example with numbers") or click a suggestion, or **Turn into** bullets, steps, a diagram, a table, a formula or a chart. The AI gets the note and what the instructor said when it was written, and the note is drawn again.
    - **Ask** is for questions about the note ("Explain simply", "Give an example", "Why does it matter?", or your own). The answer is drawn as a Q&A note right below it, from the lecture first. "Quiz me" writes a few practice questions instead, with the answers together at the end.
    - The time button shows that part of the transcript, and hovering a note marks it. **Delete** (or the Delete key) removes it.
  - **Moving things:** drag a note anywhere on the page, and drag the handle on a selected note's right edge (or press Alt+Shift+Left/Right) to make it wider or narrower. Double-click an empty spot (or use **+** above the page) to write a note of your own, and double-click a section heading to rename it (clear the name of an empty section to remove it). The undo and redo arrows above the page (or Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z while the page has focus) step back and forth through all of this; the AI's own additions aren't undo steps. Notes the app places never jump around while you read; when you delete or shrink one, the ones below it slide up, and a note that grows pushes the notes you moved out of its way. The first time notes appear, a tip says what you can do with them.
  - **Keyboard:** Tab reaches the notes (the selected one, or the first), arrow keys go from note to note, Alt+arrows move the selected note, Enter edits it, Delete removes it, and its toolbar is next in the tab order.
  - **While you edit a note or the AI works on it,** additions for that note wait until you're done.
  - **Looks:** each note is a card with a small label for its kind (Definition, Steps, Summary and so on) above its title. The page is a shade lighter than the window around it. Notes are written in Playpen Sans; Settings → Appearance → **Notes font** switches to Shantell Sans or Inter, and everything on the page is drawn again in it.
  - **Keeping them:** they save to your account with the transcript, where they were on the page. The buttons above the page copy the notes as text or save them as a web page that looks the same (fonts included).
  - **Turning them off:** Settings → Notes and AI accounts → **Take notes during lectures**. With both Claude and ChatGPT signed in, the same section picks which one writes them.
  - **Limits:** the model can't see the slides or the board, so "this one here" stays vague. A request takes about 3–5 s with Claude Haiku 5.5.
- **AI accounts:** Settings → Notes and AI accounts signs in to Claude (notes by Claude Haiku 5.5) or ChatGPT (notes by GPT-6 Luna), on your own plan. **Sign in** opens Claude's or OpenAI's sign-in page in your browser; approve there and the card shows the account. **Test** sends the model one short request and shows its answer and how long it took.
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
- **Saved lectures** are in the `lectures` table, one row per lecture, which only its own account can read or change. `supabase/setup.sql` makes the table, its rules, and the trigger that refuses a save past the account's allowance. Run the whole file again in the SQL editor whenever it changes; it's safe to rerun.
  - **Before you push:** run a changed `setup.sql` first, then push the code that needs it. Code pushed ahead of its table tells everyone who updates "Saving to your account isn't set up yet" and keeps their lectures on that computer until the file is run.
    - **The check:** `npm run check:supabase` asks the project, with the app's public key, whether it has every table, column and function `setup.sql` makes. It sees names only. A green check doesn't prove a changed policy, grant, trigger or function body was applied, so run the file after any change to it.
    - **Where it runs:** the pre-push hook (`.githooks/pre-push`, turned on by `npm install`) checks each commit you push, as committed: the tests that the app uses only tables and columns its `setup.sql` makes, then the check. It stops the push if either fails, and only warns when it can't reach the project. GitHub runs both too, on every push that changes `src/` or `supabase/` and daily on `main` (`.github/workflows/supabase.yml`).
    - **New columns:** add them with `alter table … add column if not exists` further down `setup.sql`. A column typed into `create table if not exists` never reaches a table that already exists.
  - **Allowance:** 50 MB per account. For more, add a row to `lecture_quotas` in the Table Editor: the account's `user_id` (Authentication → Users) and `bytes` (104857600 for 100 MB).
  - **The 500 MB:** the free plan's database holds 500 MB in all, so ten full accounts fill it. Most accounts never fill up; Reports → Database shows the total.
- **A new project** needs the same settings, plus `supabase/setup.sql` run in its SQL editor.
- **Free plan:** Supabase pauses a free project after a week without use, and lectures can't sync until it's restored from the dashboard. They keep saving on each computer meanwhile.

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
- `src/library.js` keeps the saved lectures. A save lands in `lectures/<account id>/` in the user-data folder first (the lecture Brotli-compressed, plus `index.json` with every card), then uploads a few seconds later to the `lectures` table as base64. An upload only replaces the row this computer last saw (`updated_at` must match); if another computer changed it since, this computer's version goes up as a new lecture instead. A save that's the same as the last one is skipped, so opening a note and closing it doesn't upload anything. It reads the account's list (a few KB) when the home screen opens, the window comes to the front, or after an error; uploads after each save skip that, since Supabase counts what's downloaded (5 GB a month on the free plan). Offline or with the account full, lectures stay marked to upload and go up once they can. `src/renderer/library-core.js` has the home screen's words and numbers (sizes, hours left, date groups, search), with no DOM, so `npm test` covers it.
  - What a lecture saves (`app.js`, `transcript.toData()` and `Board.toData()`): each paragraph's words and the times of its utterances, edits included; which utterances already have notes; the voice filter's state (`VoiceFilter.toJSON()`), so voice tags and Keep / Leave out come back and a reopened lecture can go on; and the notes as their markup, section and place on the page. Reopening runs the notes back through the same parser as the AI's, so a saved lecture can't add anything the notes vocabulary doesn't allow.
- `src/devices.js` finds your other computers. Each copy joins the account's private Realtime channel, `devices:<user id>`, and says through Presence that it's open, whether it shares Whisper, and its hardware (`src/specs.js` reads the GPU from whisper.cpp's log, or `nvidia-smi`). `src/specs.js` also decides which computers are grayed out. The channel also carries the few messages that connect two copies. Only the account itself can join it: `supabase/setup.sql` has the policies, and the project allows private channels only.
- `src/renderer/remote.js` connects two copies directly over a WebRTC data channel, using Google's and Cloudflare's public STUN servers. The computer that records sends 16-bit audio and gets text back; each pass sends only the audio the other computer doesn't have yet (about 32 KB/s while someone talks), since previews re-transcribe the growing utterance. The other computer runs each pass through its own `whisper-server`. Chromium normally hides a computer's own addresses behind mDNS names; the app turns that off (`WebRtcHideLocalIpsWithMdns`) so copies can also connect over Tailscale.
- `src/ai.js` handles the AI accounts. It runs the Claude Code and Codex binaries from `node_modules` with their own data folders (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`): `claude auth login|status|logout` and `codex login|login status|logout` for the account, and one request per prompt (`claude -p --safe-mode --tools ""` with Haiku 5.5, `codex exec` with GPT-6 Luna). The app never reads the credentials; each program keeps its own (Claude Code uses the Keychain on macOS).
- Notes: `src/renderer/notes-core.js` has the instructions for the notes model, `NotesEngine` (when to ask, one request at a time), the parser that picks finished `<section>`, `<note>` and `<add>` blocks out of an answer while it streams in, a parser for the part of LaTeX that notes use, what an addition does to a diagram (`mergeDiagram`), the diagram layout (layered, like a flowchart: rows from the arrows, fewer crossings, loops back around the side) and the hand-drawn strokes (seeded, so a note looks the same each time). No DOM, so `npm test` covers it. What an `<add>` does on the real page (which parts the pen draws again, undo, saving) needs a DOM: `npm run test:dom` runs `test/dom/notes-board.js` in a hidden Electron window.
  - The model writes notes as a small HTML vocabulary (`<note type="…">`, `<node>`/`<edge>` for diagrams, `<point>` for charts, `<eq>` and `<m>` for LaTeX). `src/renderer/notes.js` parses each block in an inert document and keeps only known tags without attributes, so nothing the model writes can run or load anything. In the outline the model gets, a diagram is listed by its box ids and a table by its rows, so an `<add>` can extend them (`mergeAdd` and `mergeRows` in `notes.js`), and a drawing with `redraw="n3"` can take the place of a text note the AI wrote (`redrawNote`). It turns them into HTML and SVG on a 960-wide page that's scaled to the pane, places them in two columns per section, and the `Pen` reveals each word with a clip-path wipe and each stroke with its dash offset, one at a time, with a pencil following.
  - Requests go through the main process: `src/ai.js` runs `claude -p` with `--output-format stream-json --include-partial-messages` and passes the text on as it arrives (`notes:text` events). Codex's answer is taken whole, at the end.
  - The fonts are in `src/renderer/fonts/` with their licenses: Inter for the app, Playpen Sans, Shantell Sans or Inter for the notes (all SIL Open Font License), and Comic Mono for code (MIT). They're bundled, so the app looks the same offline.
- `src/updater.js` handles updates and branch switches: `git fetch`, then `git merge --ff-only origin/<branch>` (or `git checkout -B <branch> origin/<branch>` for a switch), then `npm install --no-save` when the packages changed.

## Measured speed (Nov 18, 2026, 72 s test lecture)

| Hardware | Time per pass | Text behind live |
|---|---|---|
| RTX 5070 (CUDA build) | ~0.1 s | 0–0.6 s |
| Ryzen 7 7800X3D, 8 threads (CPU build) | ~6 s | 7–14 s |

Each pass costs about the same no matter how much audio it covers. Turbo keeps the full large-v3 encoder, which always processes a padded 30 s window. Shrinking that window (`audio_ctx`) makes turbo output garbage, so that shortcut doesn't work.

What this means: on a CPU-only laptop, turbo runs far behind live. Those machines need a smaller model (e.g. `small`), Parakeet (the whisper.cpp release now includes `parakeet-cli`), or cloud speech-to-text.
