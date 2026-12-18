'use strict';

// AI accounts: notes are written by a small, fast model on the student's own
// Claude, ChatGPT or Google (Antigravity) plan.
//
// TNoteTaker doesn't talk to any of them itself. It runs the official programs,
// unmodified: Claude Code (@anthropic-ai/claude-code) and Codex (@openai/codex) from
// their npm packages, and Google's Antigravity CLI (agy), which src/agy.js downloads
// from Google. They come with `npm install`, so nobody installs them separately.
// Signing in goes through each program's own login page in the browser, and each
// program keeps its own credentials (Claude Code uses the Keychain on a Mac).
// TNoteTaker never reads or stores them.
//
// Claude Code and Codex get their own folder in the app's data folder, apart from any
// copy the student installed, so their settings, hooks and instruction files stay out
// of notes. agy keeps the student's own home folder (its sign-in needs it) and gets
// its settings for each request on the command line instead. So a student who has
// their own agy keeps using it: two versions of agy would share one home folder.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const agy = require('./agy');

const PROVIDERS = {
  claude: { name: 'Claude', model: 'claude-haiku-5-5', modelName: 'Claude Haiku 5.5', folder: 'claude-code' },
  openai: { name: 'ChatGPT', model: 'gpt-6-luna', modelName: 'GPT-6 Luna', folder: 'codex' },
  antigravity: { name: 'Antigravity', model: 'gemini-4-hydrogen', modelName: 'Gemini 4 Hydrogen', folder: 'antigravity' },
};
const IDS = Object.keys(PROVIDERS);

// Every way Claude Code itself offers to sign in, so the app doesn't narrow them
// down: a Claude plan (the default), an Anthropic Console account, or SSO.
const CLAUDE_SIGN_INS = {
  plan: { flag: '--claudeai' },
  console: { flag: '--console', label: 'an Anthropic Console account (billed by API use)' },
  sso: { flag: '--sso', label: 'your organization’s SSO' },
};

const STATUS_TIMEOUT = 30_000;
const SIGN_IN_TIMEOUT = 10 * 60_000;
const COMPLETE_TIMEOUT = 120_000;
const MAX_OUTPUT = 1024 * 1024;
// After a program exits, how long its last output may take to arrive.
const EXIT_GRACE = 1000;
const MAX_CODE_LENGTH = 2000;
// Sign-in pages the app may open in the browser; the programs print these.
const SIGN_IN_HOSTS = ['claude.com', 'claude.ai', 'platform.claude.com', 'auth.openai.com', 'accounts.google.com'];

const TEST_SYSTEM = 'You check that a note-taking app can reach you. Follow the instruction exactly.';
const TEST_PROMPT = 'Reply with exactly this text and nothing else: Ready to take notes.';

// Codex release builds, by platform: package folder and Rust target.
const CODEX_TARGETS = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
};

const packageDir = (name) => path.dirname(require.resolve(`${name}/package.json`));

// The native binary from @anthropic-ai/claude-code's platform package, or the copy its
// install script puts at bin/claude.exe (that name on every OS). Under Rosetta it has to
// be the arm64 build, as Claude Code's install script picks: the x64 build needs AVX,
// which Rosetta doesn't emulate.
function findClaude() {
  const platform = agy.underRosetta() ? 'darwin-arm64' : `${process.platform}-${process.arch}`;
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const keys = process.platform === 'linux' ? [platform, `${platform}-musl`] : [platform];
  for (const key of keys) {
    try {
      const bin = path.join(packageDir(`@anthropic-ai/claude-code-${key}`), exe);
      if (fs.existsSync(bin)) return bin;
    } catch {
      // That platform package isn't installed.
    }
  }
  try {
    const bin = path.join(packageDir('@anthropic-ai/claude-code'), 'bin', 'claude.exe');
    // Without the install script, bin/claude.exe is a small placeholder.
    if (fs.statSync(bin).size > 1024 * 1024) return bin;
  } catch {
    // Not installed.
  }
  return null;
}

// Why a provider's program wasn't found.
function missingMessage(id) {
  if (id === 'claude' && agy.underRosetta()) {
    return 'Claude needs the Apple silicon build of this app, and this copy runs under Rosetta. Quit TNoteTaker and install Node.js for Apple silicon. Then, in the clone, delete node_modules and run npm install, and npm run mac-app if you open the app from Applications.';
  }
  if (id === 'antigravity') {
    return agy.buildFor()
      ? 'The Antigravity CLI isn’t downloaded yet. Click Sign in on the Antigravity card in Settings to download it.'
      : `Google has no Antigravity CLI for this computer (${agy.platformKey()}). Install agy from https://antigravity.google if you can, and make sure it’s on PATH.`;
  }
  return `${PROVIDERS[id].name} support isn't installed. Run npm install.`;
}

function findCodex() {
  const platform = `${process.platform}-${process.arch}`;
  const target = CODEX_TARGETS[platform];
  if (!target) return null;
  try {
    const bin = path.join(packageDir(`@openai/codex-${platform}`), 'vendor', target, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
    return fs.existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

// agy: one the student installed, or else the copy TNoteTaker downloaded (src/agy.js).
function findAntigravity({ binDir } = {}) {
  return locateAntigravity(binDir).bin;
}

// An agy the student installed (src/agy.js).
const findInstalledAntigravity = () => agy.findInstalled();

// --- Reading the programs' output (no Electron here, so tests can cover it) ---

// Claude Code's `auth status --json`.
function parseClaudeStatus(stdout) {
  let info;
  try {
    info = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!info || typeof info !== 'object') return null;
  if (!info.loggedIn) return { signedIn: false };
  const account = typeof info.email === 'string' ? info.email : '';
  if (info.authMethod === 'claude.ai') {
    const plan = typeof info.subscriptionType === 'string' && info.subscriptionType ? info.subscriptionType : '';
    return { signedIn: true, account, plan: plan ? `${plan[0].toUpperCase()}${plan.slice(1)} plan` : '', via: '' };
  }
  // Signing in with --console makes Claude Code a key of its own.
  if (info.authMethod === 'api_key' && info.apiKeySource === '/login managed key') {
    return { signedIn: true, account, plan: 'Console account', via: '' };
  }
  // The rest come from the environment the app was started in, which Claude Code honors.
  const via =
    {
      api_key: 'an API key from your environment',
      oauth_token: 'a token from your environment',
      api_key_helper: 'an API key helper',
      third_party: 'a cloud provider set up in your environment',
    }[info.authMethod] || `${info.authMethod || 'an unknown method'}`;
  return { signedIn: true, account, plan: '', via };
}

// Codex's `login status` prints a line such as "Logged in using ChatGPT" or "Not logged in".
function parseCodexStatus(output) {
  if (/\bnot logged in\b/i.test(output)) return { signedIn: false };
  const match = /logged in using (.+)/i.exec(output);
  if (!match) return null;
  const how = match[1].trim();
  if (/^chatgpt\b/i.test(how)) return { signedIn: true, account: '', plan: '', via: '' };
  return { signedIn: true, account: '', plan: '', via: /api key/i.test(how) ? 'an API key' : how };
}

// `agy login --status` exits 0 when signed in, 1 with "not signed in" otherwise.
// Older `agy` versions (< 1.5.28) reject `login` and fall back to `agy usage`,
// which exits 0 when signed in or prints "Please sign in" when signed out.
function parseAntigravityStatus(out) {
  const combined = `${out?.stdout || ''}\n${out?.stderr || ''}`;
  if (out?.code === 0) {
    const email = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(combined)?.[0] || '';
    return { signedIn: true, account: email, plan: '', via: '' };
  }
  if (/\b(?:not signed in|please sign in)\b/i.test(combined)) return { signedIn: false };
  return null;
}

const isUnsupportedAgyLogin = (out) =>
  /unexpected argument ["']?login["']?|Prompts are read only from -p\/--print/i.test(`${out?.stdout || ''}\n${out?.stderr || ''}`);

// The sign-in page a login command prints, if it's one the app may open.
function findSignInUrl(output) {
  for (const [candidate] of output.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    let url;
    try {
      url = new URL(candidate);
    } catch {
      continue;
    }
    if (url.protocol === 'https:' && SIGN_IN_HOSTS.includes(url.hostname)) return url.href;
  }
  return null;
}

// Claude Code's `-p --output-format json` result.
function parseClaudeResult(stdout) {
  let result;
  try {
    result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  } catch {
    throw new Error(lastLine(stdout) || 'Claude Code returned no answer.');
  }
  if (result?.type !== 'result') throw new Error('Claude Code returned no answer.');
  if (result.is_error || result.subtype !== 'success') {
    throw new Error(typeof result.result === 'string' && result.result ? result.result : `Claude Code stopped (${result.subtype || 'error'}).`);
  }
  const models = Object.keys(result.modelUsage || {});
  return { text: String(result.result ?? '').trim(), model: models[0] || '' };
}

// The text in one line of Claude Code's `--output-format stream-json
// --include-partial-messages` output: a piece of the answer as it's written, or ''.
function claudeStreamText(line) {
  if (!line.startsWith('{') || !line.includes('text_delta')) return '';
  try {
    const event = JSON.parse(line);
    // A subagent's text would come with a parent_tool_use_id; notes have no tools.
    if (event.type !== 'stream_event' || event.parent_tool_use_id) return '';
    const inner = event.event;
    return inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta' ? String(inner.delta.text ?? '') : '';
  } catch {
    return '';
  }
}

// Codex's `exec --json` events, one JSON object per line.
function parseCodexEvents(stdout) {
  let text = null;
  let error = '';
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = String(event.item.text ?? '');
    else if (event.type === 'turn.failed') error = event.error?.message || 'Codex stopped.';
    else if (event.type === 'error' && event.message) error = event.message;
  }
  if (error) throw new Error(error);
  if (text === null) throw new Error('Codex returned no answer.');
  return { text: text.trim(), model: '' };
}

// Partial response text from one line of `agy --output-format stream-json`.
function antigravityStreamText(line) {
  if (!line.startsWith('{') || !line.includes('text_delta')) return '';
  try {
    const event = JSON.parse(line);
    if (event.event !== 'step_update') return '';
    const step = event.step_update;
    // Skip DONE so complete() doesn't emit the final response twice when ACTIVE chunks streamed.
    if (step?.step_type !== 'agent_response' || step.state === 'DONE') return '';
    return typeof step.text_delta === 'string' ? step.text_delta : '';
  } catch {
    return '';
  }
}

// Antigravity's `--output-format stream-json` events, one JSON object per line.
function parseAntigravityEvents(stdout) {
  let model = '';
  let result = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.event === 'init' && typeof event.init?.model === 'string') model = event.init.model;
    else if (event.event === 'result' && event.result) result = event.result;
  }
  if (!result) throw new Error(lastLine(stdout) || 'Antigravity returned no answer.');
  if (result.status !== 'SUCCESS') {
    throw new Error(typeof result.error === 'string' && result.error ? result.error : `Antigravity stopped (${result.status || 'error'}).`);
  }
  return { text: String(result.response ?? '').trim(), model };
}

// The last meaningful line of a program's output, for error messages.
function lastLine(output) {
  const lines = String(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^WARNING: proceeding, even though/i.test(line));
  return lines.at(-1) || '';
}

// TOML basic string for a Codex `-c key=value` override. JSON's escapes are valid TOML.
const tomlString = (text) => JSON.stringify(text);

// --- Running the programs ---

// One provider's program: where it lives, its folder, and the arguments for each job.
// `binDir` is where agy downloads go (src/agy.js; tests only).
function programFor(id, dataDir, { binDir } = {}) {
  const home = path.join(dataDir, PROVIDERS[id].folder);
  const workDir = path.join(dataDir, 'work');
  if (id === 'claude') {
    return {
      bin: findClaude(),
      home,
      workDir,
      // CLAUDE_CONFIG_DIR keeps this sign-in apart from any Claude Code the student uses.
      // The app pins the version in package.json, so Claude Code doesn't update itself.
      env: { CLAUDE_CONFIG_DIR: home, DISABLE_AUTOUPDATER: '1' },
      status: ['auth', 'status', '--json'],
      signIn: (method) => ['auth', 'login', CLAUDE_SIGN_INS[method].flag],
      signInMethods: Object.keys(CLAUDE_SIGN_INS),
      signOut: ['auth', 'logout'],
      // --safe-mode skips CLAUDE.md files, hooks, plugins and MCP servers; sign-in still works.
      // Streaming (notes) prints one JSON event per line, with the text as it's written.
      complete: (system, { stream = false } = {}) => [
        '-p', '--safe-mode', '--model', PROVIDERS.claude.model, '--tools', '', '--no-session-persistence',
        ...(stream ? ['--output-format', 'stream-json', '--verbose', '--include-partial-messages'] : ['--output-format', 'json']),
        '--system-prompt', system,
      ],
      streams: true,
      streamText: claudeStreamText,
      parseStatus: (out) => parseClaudeStatus(out.stdout),
      parseResult: (out) => parseClaudeResult(out.stdout),
    };
  }
  if (id === 'openai') {
    return {
      bin: findCodex(),
      home,
      workDir,
      env: { CODEX_HOME: home },
      status: ['login', 'status'],
      signIn: () => ['login'],
      signInMethods: ['plan'],
      signOut: ['logout'],
      // The prompt comes on stdin ("-"). Read-only sandbox, no saved session, and none of
      // the student's config or rules.
      complete: (system) => [
        'exec', '--json', '--model', PROVIDERS.openai.model, '--skip-git-repo-check', '--ephemeral',
        '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only', '--color', 'never',
        '-c', 'model_reasoning_effort="low"', '-c', `developer_instructions=${tomlString(system)}`, '-',
      ],
      parseStatus: (out) => parseCodexStatus(`${out.stdout}\n${out.stderr}`),
      parseResult: (out) => parseCodexEvents(out.stdout),
    };
  }
  return {
    ...locateAntigravity(binDir),
    locate: () => locateAntigravity(binDir),
    // Downloads agy when there's none yet. Resolves with the fields that change.
    download: agy.buildFor() ? async (options) => locateAntigravity(binDir, { bundled: await agy.ensure({ binDir, ...options }) }) : null,
    downloadSize: agy.buildFor()?.size || 0,
    home,
    workDir,
    status: ['login', '--status'],
    statusFallback: ['usage'],
    signIn: () => ['login'],
    signInMethods: ['plan'],
    signOut: ['logout'],
    complete: () => [
      '--model', PROVIDERS.antigravity.model,
      '--effort', 'low',
      '--disable-slash-commands',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--settings', JSON.stringify({ toolPermission: 'strict', permissions: { deny: ['*'] } }),
    ],
    formatInput: (system, prompt) => `${JSON.stringify({ event: 'user', message: { content: `${system}\n\n${prompt}` } })}\n`,
    streams: true,
    streamText: antigravityStreamText,
    parseStatus: (out) => parseAntigravityStatus(out),
    parseResult: (out) => parseAntigravityEvents(out.stdout),
  };
}

// Which agy runs, and how. Keep the user's real HOME so keyring auth and browser launch
// work; --settings and --disable-slash-commands isolate each notes request. One the
// student installed comes first (see the top of this file); it may update itself, and
// the app updates it when it's too old to sign in here. The copy TNoteTaker downloaded
// stays the version src/agy.js pins.
function locateAntigravity(binDir, { installed = findInstalledAntigravity(), bundled = installed ? null : agy.findBundled(binDir) } = {}) {
  if (installed) return { bin: installed, env: {}, update: ['update'] };
  return { bin: bundled, env: bundled ? agy.ENV : {}, update: null };
}

// Starts a program. `done` resolves with its exit code and output once it exits, or
// rejects if it couldn't start or ran past the timeout (it's stopped then). Its input
// gets `input` and then closes, unless `input` is null (sign-in may still need a code).
// `onLine` gets each complete line of its standard output as it arrives.
function launch(program, args, { input = '', timeout, onOutput, onLine } = {}) {
  fs.mkdirSync(program.home, { recursive: true });
  fs.mkdirSync(program.workDir, { recursive: true });
  const proc = spawn(program.bin, args, {
    cwd: program.workDir,
    env: { ...process.env, ...program.env },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let partial = ''; // the start of a line of standard output still coming in
  let timedOut = false;
  const decoder = new StringDecoder('utf8');
  const collect = (which) => (chunk) => {
    const text = which === 'out' ? decoder.write(chunk) : chunk.toString('utf8');
    if (which === 'out') {
      stdout = (stdout + text).slice(-MAX_OUTPUT);
      if (onLine) {
        const lines = (partial + text).split(/\r?\n/);
        partial = lines.pop();
        for (const line of lines) onLine(line);
      }
    } else {
      stderr = (stderr + text).slice(-MAX_OUTPUT);
    }
    onOutput?.(`${stdout}\n${stderr}`);
  };
  proc.stdout.on('data', collect('out'));
  proc.stderr.on('data', collect('err'));
  // A program that exits before reading all of its input closes the pipe; that's not an error here.
  proc.stdin.on('error', () => {});
  if (input !== null) proc.stdin.end(input, 'utf8');

  const done = new Promise((resolve, reject) => {
    let exited = null;
    let graceTimer = null;
    let finished = false;
    const timer = timeout
      ? setTimeout(() => {
          timedOut = true;
          proc.kill();
        }, timeout)
      : null;
    const finish = (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      // Let go of the pipes: a browser the program opened may still hold the other end.
      proc.stdout.destroy();
      proc.stderr.destroy();
      if (err) reject(err);
      else if (timedOut) reject(Object.assign(new Error('timed out'), { timedOut: true }));
      else {
        if (onLine && partial) onLine(partial);
        partial = '';
        resolve({ ...exited, stdout, stderr });
      }
    };
    proc.once('error', (err) => finish(err));
    // 'close' waits for the output pipes to close, which never happens while a browser
    // the program started holds them (the sign-in commands open one). So the exit
    // counts, after a moment for the last output to arrive.
    proc.once('exit', (code, signal) => {
      exited = { code, signal };
      graceTimer = setTimeout(finish, EXIT_GRACE);
    });
    proc.once('close', (code, signal) => {
      exited ??= { code, signal };
      finish();
    });
  });
  return { proc, done };
}

// account.state is one of:
//   checking      reading the sign-in status
//   signed-out    not signed in
//   downloading   getting the program before signing in (account.download: { received, total })
//   signing-in    the login page is open in the browser (account.canOpenPage, account.needsCode)
//   signed-in     ready (account.account, account.plan, account.via)
//   signing-out   signing out
//   missing       the program isn't installed (npm install didn't finish). If
//                 account.downloadSize isn't 0 (Antigravity), Sign in downloads it first.
//   error         the status couldn't be read (account.message)
// account.test is { state: 'idle' | 'running' | 'ok' | 'error', text, ms, model, message }.
// `programs` swaps in stand-ins for the real programs, and `binDir` is where agy
// downloads go (tests only).
function createAi({ dataDir, openExternal, onChange, programs: standIns = {}, binDir }) {
  const accounts = {};
  const programs = {};
  const signIns = {}; // id → { proc, url, cancelled }, or { download, cancelled } while downloading
  // Bumped by each status check, sign-in and sign-out, so an older check can't
  // overwrite what a newer one found.
  const epochs = Object.fromEntries(IDS.map((id) => [id, 0]));
  const running = new Set(); // every program still running, stopped on quit
  const requests = Object.fromEntries(IDS.map((id) => [id, new Set()])); // model requests, by account
  // Bumped when a sign-in or sign-out starts: a request from before then belongs to the old account.
  const generations = Object.fromEntries(IDS.map((id) => [id, 0]));
  let stopped = false; // the app is quitting: start nothing new

  for (const id of IDS) {
    const { name, modelName } = PROVIDERS[id];
    programs[id] = standIns[id] ?? programFor(id, dataDir, { binDir });
    accounts[id] = {
      id, name, modelName, state: 'checking', account: '', plan: '', via: '', message: '',
      canOpenPage: false, needsCode: false, test: { state: 'idle' },
      downloadSize: programs[id].download ? programs[id].downloadSize || 0 : 0, download: null,
      // Other ways to sign in, for the card's "Or sign in with" line.
      otherSignIns: id === 'claude' ? Object.entries(CLAUDE_SIGN_INS).filter(([, m]) => m.label).map(([method, m]) => ({ method, label: m.label })) : [],
    };
  }

  const snapshot = () =>
    Object.fromEntries(
      IDS.map((id) => [
        id,
        {
          ...accounts[id],
          test: { ...accounts[id].test },
          download: accounts[id].download && { ...accounts[id].download },
          otherSignIns: accounts[id].otherSignIns.map((m) => ({ ...m })),
        },
      ]),
    );
  const set = (id, patch) => {
    accounts[id] = { ...accounts[id], ...patch };
    onChange?.(snapshot());
  };

  function check(id) {
    if (!IDS.includes(id)) throw new Error(`Unknown AI account: ${id}`);
    return programs[id];
  }

  // Runs a program to the end, keeping track of it so quitting the app stops it.
  async function runToEnd(id, args, options) {
    if (stopped) throw new Error('TNoteTaker is quitting.');
    const run = launch(programs[id], args, options);
    running.add(run.proc);
    try {
      return await run.done;
    } finally {
      running.delete(run.proc);
    }
  }

  async function refresh(id) {
    const program = check(id);
    if (stopped || ['downloading', 'signing-in', 'signing-out'].includes(accounts[id].state)) return snapshot();
    if (!program.bin && program.locate) Object.assign(program, program.locate());
    if (!program.bin) {
      // One that downloads at sign-in isn't a problem yet; its card says so.
      set(id, { state: 'missing', message: program.download ? '' : missingMessage(id) });
      return snapshot();
    }
    const epoch = ++epochs[id];
    // A known state stays on screen while it's checked again, so opening Settings doesn't flicker.
    if (!['signed-in', 'signed-out'].includes(accounts[id].state)) set(id, { state: 'checking', message: '' });
    let parsed = null;
    let failure = '';
    try {
      let out = await runToEnd(id, program.status, { timeout: STATUS_TIMEOUT });
      parsed = program.parseStatus(out);
      if (!parsed && program.statusFallback && (id !== 'antigravity' || isUnsupportedAgyLogin(out))) {
        out = await runToEnd(id, program.statusFallback, { timeout: STATUS_TIMEOUT });
        parsed = program.parseStatus(out);
      }
      if (!parsed) failure = lastLine(`${out.stdout}\n${out.stderr}`);
    } catch (err) {
      failure = err.timedOut ? 'Checking the sign-in took too long.' : err.message;
    }
    if (epochs[id] !== epoch) return snapshot();
    if (!parsed) {
      set(id, { state: 'error', message: `Couldn't check the sign-in: ${failure || 'no answer'}` });
    } else if (parsed.signedIn) {
      set(id, { state: 'signed-in', account: parsed.account, plan: parsed.plan, via: parsed.via, message: '' });
    } else {
      set(id, { state: 'signed-out', account: '', plan: '', via: '', message: '', test: { state: 'idle' } });
    }
    return snapshot();
  }

  const refreshAll = () => Promise.all(IDS.map((id) => refresh(id))).then(snapshot);

  // A sign-in or sign-out is starting: stop the old account's model requests, and
  // keep their results (a test, say) from landing on the new account.
  function accountChanging(id) {
    epochs[id]++;
    generations[id]++;
    for (const proc of requests[id]) proc.kill();
    requests[id].clear();
  }

  // Starts the program's own sign-in. It opens the login page in the browser and
  // finishes on its own once the student approves there. `method` is one of
  // signInMethods ('plan' unless the student picked another way).
  function signIn(id, method = 'plan') {
    const program = check(id);
    if (!program.signInMethods.includes(method)) throw new Error(`Unknown way to sign in: ${method}`);
    if (stopped || ['downloading', 'signing-in', 'signing-out'].includes(accounts[id].state)) return snapshot();
    if (!program.bin && program.locate) Object.assign(program, program.locate());
    if (!program.bin) return program.download ? download(id, method) : refresh(id);

    accountChanging(id);
    const attempt = { proc: null, url: null, cancelled: false };
    const startAttempt = () => {
      const started = launch(program, program.signIn(method), {
        input: null,
        timeout: SIGN_IN_TIMEOUT,
        onOutput: (output) => {
          if (!attempt.url) {
            attempt.url = findSignInUrl(output);
            if (attempt.url) set(id, { canOpenPage: true });
          }
          if (id === 'antigravity' && !accounts[id].needsCode && /paste the authorization code/i.test(output)) {
            set(id, { needsCode: true });
          }
        },
      });
      attempt.proc = started.proc;
      running.add(started.proc);
      return started;
    };
    const finishAttempt = async (started) => {
      try {
        return { out: await started.done, err: null };
      } catch (err) {
        return { out: null, err };
      } finally {
        running.delete(started.proc);
      }
    };
    const errMessage = (err) => (err.timedOut ? 'Sign-in timed out. Try again.' : `Couldn't start sign-in: ${err.message}`);
    const run = startAttempt();
    signIns[id] = attempt;
    set(id, { state: 'signing-in', message: '', canOpenPage: false, needsCode: false, test: { state: 'idle' } });

    (async () => {
      const { out, err } = await finishAttempt(run);
      let message = '';
      if (attempt.cancelled || stopped) {
        message = '';
      } else if (err) {
        message = errMessage(err);
      } else if (out.code !== 0) {
        if (id === 'antigravity' && isUnsupportedAgyLogin(out)) {
          let retried = false;
          if (program.update) {
            const updater = launch(program, program.update, { timeout: SIGN_IN_TIMEOUT });
            attempt.proc = updater.proc;
            running.add(updater.proc);
            const updated = await finishAttempt(updater);
            if (attempt.cancelled || stopped) {
              retried = true;
            } else if (!updated.err && updated.out.code === 0) {
              const retry = startAttempt();
              const next = await finishAttempt(retry);
              retried = true;
              if (attempt.cancelled || stopped) message = '';
              else if (next.err) message = errMessage(next.err);
              else if (next.out.code !== 0) message = lastLine(`${next.out.stdout}\n${next.out.stderr}`) || `Sign-in stopped (exit code ${next.out.code}).`;
            }
          }
          if (!retried) {
            message = program.update
              ? 'Antigravity CLI needs an update for sign-in here (v1.5.28+). Run “agy update” in Terminal, or sign in interactively by running “agy”.'
              : 'The Antigravity CLI that came with TNoteTaker can’t sign in here. Update TNoteTaker (Settings → Updates).';
          }
        } else {
          message = lastLine(`${out.stdout}\n${out.stderr}`) || `Sign-in stopped (exit code ${out.code}).`;
        }
      }
      if (signIns[id] === attempt) delete signIns[id];
      if (stopped) return;
      set(id, { state: 'checking', canOpenPage: false, needsCode: false });
      await refresh(id);
      if (message && accounts[id].state !== 'signed-in') set(id, { message });
    })();
    return snapshot();
  }

  // Downloads the program (agy), then signs in with it unless it's signed in already
  // (it shares the student's own agy's sign-in).
  function download(id, method) {
    const program = programs[id];
    const attempt = { download: new AbortController(), cancelled: false };
    signIns[id] = attempt;
    epochs[id]++;
    set(id, { state: 'downloading', message: '', download: { received: 0, total: program.downloadSize || 0 }, test: { state: 'idle' } });
    let shown = 0;
    const onProgress = ({ received, total }) => {
      if (Date.now() - shown < 250 || signIns[id] !== attempt) return;
      shown = Date.now();
      set(id, { download: { received, total: total || program.downloadSize || 0 } });
    };
    program
      .download({ signal: attempt.download.signal, onProgress })
      .then(
        (found) => {
          Object.assign(program, found);
          return '';
        },
        (err) => (attempt.cancelled || stopped ? '' : `Couldn’t download the ${PROVIDERS[id].name} CLI: ${err.message}`),
      )
      .then(async (message) => {
        if (signIns[id] === attempt) delete signIns[id];
        if (stopped) return;
        set(id, { state: 'checking', download: null });
        await refresh(id);
        if (message) set(id, { message });
        else if (!attempt.cancelled && accounts[id].state === 'signed-out') signIn(id, method);
      });
    return snapshot();
  }

  function cancelSignIn(id) {
    check(id);
    const attempt = signIns[id];
    if (attempt) {
      attempt.cancelled = true;
      if (attempt.download) attempt.download.abort();
      else attempt.proc.kill();
    }
    return snapshot();
  }

  // Opens the login page again, for when the browser didn't open or was closed.
  // Claude Code's printed link is its manual one: that page shows a code to paste back.
  async function openSignInPage(id) {
    check(id);
    const attempt = signIns[id];
    if (!attempt?.url) return { ok: false, message: 'The sign-in page isn’t ready yet.' };
    await openExternal(attempt.url);
    if (id === 'claude') set(id, { needsCode: true });
    return { ok: true };
  }

  // Passes the code from a manual login page (Claude Code or Antigravity) to the CLI,
  // which asked for it on stdin. The app doesn't keep it.
  function submitCode(id, code) {
    check(id);
    const attempt = signIns[id];
    const clean = typeof code === 'string' ? code.trim() : '';
    if (!attempt?.proc || (id !== 'claude' && id !== 'antigravity')) return { ok: false, message: 'Nothing is waiting for a code.' };
    if (!clean || clean.length > MAX_CODE_LENGTH || /\s/.test(clean)) return { ok: false, message: 'That doesn’t look like a sign-in code.' };
    attempt.proc.stdin.write(`${clean}\n`);
    return { ok: true };
  }

  async function signOut(id) {
    const program = check(id);
    if (!program.bin || ['signing-in', 'signing-out'].includes(accounts[id].state)) return snapshot();
    accountChanging(id);
    set(id, { state: 'signing-out', message: '', test: { state: 'idle' } });
    let message = '';
    try {
      const out = await runToEnd(id, program.signOut, { timeout: STATUS_TIMEOUT });
      if (out.code !== 0) message = lastLine(`${out.stdout}\n${out.stderr}`) || `Sign-out failed (exit code ${out.code}).`;
    } catch (err) {
      message = err.timedOut ? 'Signing out took too long.' : err.message;
    }
    set(id, { state: 'checking' });
    await refresh(id);
    if (message) set(id, { message: `Couldn't sign out: ${message}` });
    return snapshot();
  }

  // Sends one prompt to the account's model and resolves with { text, model, ms }.
  // Notes are written through this. With `onText`, the answer streams: onText gets
  // each piece as the model writes it (all at once at the end where the program
  // can't stream). `signal` (an AbortSignal) stops the request.
  async function complete(id, { system, prompt, timeout = COMPLETE_TIMEOUT, onText = null, signal = null }) {
    const program = check(id);
    if (!program.bin) throw new Error(missingMessage(id));
    if (['signed-out', 'signing-in', 'signing-out'].includes(accounts[id].state)) throw new Error(`Sign in to ${PROVIDERS[id].name} first.`);
    if (typeof system !== 'string' || typeof prompt !== 'string' || !prompt) throw new Error('Nothing to send.');
    if (stopped) throw new Error('TNoteTaker is quitting.');
    if (signal?.aborted) throw new Error('Stopped.');
    const started = Date.now();
    const generation = generations[id];
    const stream = Boolean(onText && program.streams);
    let streamed = '';
    const onLine = stream
      ? (line) => {
          const piece = program.streamText(line);
          if (!piece) return;
          streamed += piece;
          onText(piece);
        }
      : undefined;
    const input = program.formatInput ? program.formatInput(system, prompt) : prompt;
    const run = launch(program, program.complete(system, { stream }), { input, timeout, onLine });
    running.add(run.proc);
    requests[id].add(run.proc);
    let aborted = false;
    const stop = () => {
      aborted = true;
      run.proc.kill();
    };
    signal?.addEventListener('abort', stop, { once: true });
    let out;
    try {
      out = await run.done;
    } catch (err) {
      if (aborted) throw new Error('Stopped.');
      throw new Error(err.timedOut ? `${PROVIDERS[id].modelName} took longer than ${Math.round(timeout / 1000)} s.` : err.message);
    } finally {
      signal?.removeEventListener('abort', stop);
      running.delete(run.proc);
      requests[id].delete(run.proc);
    }
    if (aborted) throw new Error('Stopped.');
    if (generations[id] !== generation) throw new Error(`The ${PROVIDERS[id].name} account changed during the request.`);
    let result;
    try {
      result = program.parseResult(out);
    } catch (err) {
      // A failed run can still print its reason only on stderr.
      if (out.code !== 0 && lastLine(out.stderr)) throw new Error(lastLine(out.stderr));
      throw err;
    }
    // Whatever didn't stream (all of it, for Codex) arrives now.
    if (onText) {
      if (!streamed) onText(result.text);
      else if (result.text.startsWith(streamed) && result.text.length > streamed.length) onText(result.text.slice(streamed.length));
      else if (result.text.startsWith(streamed.trim()) && result.text.length > streamed.trim().length) onText(result.text.slice(streamed.trim().length));
    }
    return { ...result, model: result.model || PROVIDERS[id].model, ms: Date.now() - started };
  }

  // Which signed-in account writes notes: `preferred` if it's signed in, or else
  // the first one that is. null when none is.
  function notesAccount(preferred) {
    const ready = IDS.filter((id) => accounts[id].state === 'signed-in');
    if (ready.includes(preferred)) return preferred;
    return ready[0] ?? null;
  }

  // A real request to the model, to show that the sign-in works.
  async function test(id) {
    check(id);
    if (accounts[id].test.state === 'running') return snapshot();
    const generation = generations[id];
    set(id, { test: { state: 'running' } });
    try {
      const { text, model, ms } = await complete(id, { system: TEST_SYSTEM, prompt: TEST_PROMPT });
      if (generations[id] === generation) set(id, { test: { state: 'ok', text, model, ms } });
    } catch (err) {
      // A sign-in or sign-out since then stopped this test; its card has moved on.
      if (generations[id] !== generation) return snapshot();
      set(id, { test: { state: 'error', message: err.message } });
      // A failure can mean the sign-in ended (expired or revoked); show the real status.
      refresh(id);
    }
    return snapshot();
  }

  function stopAll() {
    stopped = true;
    for (const proc of running) proc.kill();
    running.clear();
    for (const attempt of Object.values(signIns)) attempt.download?.abort();
  }

  return { status: snapshot, refresh, refreshAll, signIn, cancelSignIn, openSignInPage, submitCode, signOut, complete, notesAccount, test, stopAll };
}

module.exports = {
  PROVIDERS,
  createAi,
  findClaude,
  findCodex,
  findAntigravity,
  parseClaudeStatus,
  parseCodexStatus,
  parseAntigravityStatus,
  findSignInUrl,
  launch,
  programFor,
  parseClaudeResult,
  parseCodexEvents,
  parseAntigravityEvents,
  claudeStreamText,
  antigravityStreamText,
};
