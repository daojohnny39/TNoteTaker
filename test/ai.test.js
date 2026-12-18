'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  antigravityStreamText,
  claudeStreamText,
  createAi,
  findAntigravity,
  findClaude,
  findCodex,
  findSignInUrl,
  launch,
  parseAntigravityEvents,
  parseAntigravityStatus,
  parseClaudeResult,
  parseClaudeStatus,
  parseCodexEvents,
  parseCodexStatus,
  programFor,
} = require('../src/ai');

test('finds the Claude Code and Codex programs that npm installed', () => {
  for (const bin of [findClaude(), findCodex()]) {
    assert.ok(bin, 'program not found');
    assert.ok(fs.statSync(bin).size > 1024 * 1024, `${bin} is too small to be the program`);
  }
});

test('reads Claude Code sign-in status', () => {
  assert.deepEqual(parseClaudeStatus(JSON.stringify({ loggedIn: false, authMethod: 'none' })), { signedIn: false });
  assert.deepEqual(
    parseClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'a@b.edu', subscriptionType: 'pro' })),
    { signedIn: true, account: 'a@b.edu', plan: 'Pro plan', via: '' },
  );
  assert.deepEqual(
    parseClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiKeySource: '/login managed key', email: 'a@b.edu' })),
    { signedIn: true, account: 'a@b.edu', plan: 'Console account', via: '' },
  );
  const viaKey = parseClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }));
  assert.equal(viaKey.signedIn, true);
  assert.match(viaKey.via, /API key from your environment/);
  assert.match(parseClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: 'third_party' })).via, /cloud provider/);
  assert.equal(parseClaudeStatus('Not JSON'), null);
  assert.equal(parseClaudeStatus('null'), null);
});

test('signs in to Claude every way Claude Code offers, and to ChatGPT through Codex', () => {
  const claude = programFor('claude', os.tmpdir());
  assert.deepEqual(claude.signInMethods, ['plan', 'console', 'sso']);
  assert.deepEqual(claude.signInMethods.map((m) => claude.signIn(m).at(-1)), ['--claudeai', '--console', '--sso']);
  const codex = programFor('openai', os.tmpdir());
  assert.deepEqual(codex.signIn('plan'), ['login']);
  // The system prompt reaches Codex as a TOML string, so quotes and new lines survive.
  const args = codex.complete('Say "hi"\nthen stop \\ now');
  assert.ok(args.includes('developer_instructions="Say \\"hi\\"\\nthen stop \\\\ now"'), args.join(' '));
  // An empty --tools gives Haiku no tools at all.
  const claudeArgs = claude.complete('x');
  assert.equal(claudeArgs[claudeArgs.indexOf('--tools') + 1], '');
});

test('reads Codex sign-in status', () => {
  const warning = 'WARNING: proceeding, even though we could not create PATH aliases: …\n';
  assert.deepEqual(parseCodexStatus(`${warning}Logged in using ChatGPT\n`), { signedIn: true, account: '', plan: '', via: '' });
  assert.deepEqual(parseCodexStatus(`${warning}Not logged in\n`), { signedIn: false });
  assert.equal(parseCodexStatus('Logged in using an API key - sk-proj-***ABCD').via, 'an API key');
  assert.equal(parseCodexStatus('something else'), null);
});

test('finds the sign-in page in login output, and only on the expected sites', () => {
  const claude =
    'Opening browser to sign in…\nIf the browser didn\'t open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y\nPaste code here if prompted > ';
  assert.equal(findSignInUrl(claude), 'https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y');
  const codex =
    'Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\nhttps://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x\n';
  assert.equal(findSignInUrl(codex), 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x');
  assert.equal(findSignInUrl('visit https://claude.com.example.net/login or http://claude.ai/x'), null);
  assert.equal(findSignInUrl('nothing yet'), null);
});

test('reads a Claude Code answer', () => {
  const ok = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: ' Ready to take notes. ',
    modelUsage: { 'claude-haiku-5-5': { outputTokens: 6 } },
  });
  assert.deepEqual(parseClaudeResult(`${ok}\n`), { text: 'Ready to take notes.', model: 'claude-haiku-5-5' });
  const failed = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
  assert.throws(() => parseClaudeResult(failed), /Not logged in/);
  assert.throws(() => parseClaudeResult('Error: something broke'), /something broke/);
});

test('reads a Codex answer from its events', () => {
  const events = [
    { type: 'thread.started', thread_id: 't' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Ready to take notes.' } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } },
  ];
  const stdout = events.map((e) => JSON.stringify(e)).join('\n');
  assert.deepEqual(parseCodexEvents(stdout), { text: 'Ready to take notes.', model: '' });
  const failed = [{ type: 'turn.started' }, { type: 'turn.failed', error: { message: 'The model `x` does not exist' } }];
  assert.throws(() => parseCodexEvents(failed.map((e) => JSON.stringify(e)).join('\n')), /does not exist/);
  assert.throws(() => parseCodexEvents(''), /no answer/);
});

test('a program counts as finished when it exits, even if something it started keeps its output open', async () => {
  // Sign-in commands open a browser, which can get their output pipes and keep them open
  // for as long as it runs. The helper here stands in for the browser for 4 s.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-'));
  const program = { bin: process.execPath, home: path.join(dir, 'home'), workDir: path.join(dir, 'work'), env: {} };
  const script = path.join(dir, 'opens-helper.js');
  fs.writeFileSync(
    script,
    `const { spawn } = require('node:child_process');
if (process.platform === 'win32') {
  // How Windows programs open a browser: \`start\` passes the pipes on.
  spawn('cmd.exe', ['/d', '/s', '/c', 'start "" /b "' + process.execPath + '" -e "setTimeout(Object, 4000)"'], {
    stdio: 'inherit',
    windowsVerbatimArguments: true,
  });
} else {
  spawn(process.execPath, ['-e', 'setTimeout(Object, 4000)'], { stdio: 'inherit', detached: true }).unref();
}
console.log('started');
`,
  );
  const started = Date.now();
  const out = await launch(program, [script]).done;
  assert.equal(out.code, 0);
  assert.match(out.stdout, /started/);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms: waited for the helper instead of the program`);
});

test('a program that runs too long is stopped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-'));
  const program = { bin: process.execPath, home: path.join(dir, 'home'), workDir: path.join(dir, 'work'), env: {} };
  await assert.rejects(launch(program, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 300 }).done, (err) => err.timedOut === true);
});

test('a test that is still running when the account changes is stopped, and its answer is dropped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-'));
  // Stand-in for Claude Code: always signed in, and slow to answer.
  const standIn = {
    bin: process.execPath,
    home: path.join(dir, 'home'),
    workDir: path.join(dir, 'work'),
    env: {},
    status: ['-e', 'console.log("in")'],
    signIn: () => ['-e', 'setTimeout(Object, 60000)'],
    signInMethods: ['plan'],
    signOut: ['-e', ''],
    complete: () => ['-e', 'setTimeout(() => console.log("old account"), 3000)'],
    parseStatus: (out) => ({ signedIn: out.stdout.includes('in'), account: 'student@school.edu', plan: '', via: '' }),
    parseResult: (out) => ({ text: out.stdout.trim(), model: '' }),
  };
  const ai = createAi({ dataDir: dir, openExternal: async () => {}, programs: { claude: standIn } });
  await ai.refresh('claude');
  assert.equal(ai.status().claude.state, 'signed-in');

  const started = Date.now();
  const testing = ai.test('claude');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(ai.status().claude.test.state, 'running');
  await ai.signOut('claude');
  await testing;
  assert.equal(ai.status().claude.test.state, 'idle', 'the old answer landed on the new sign-in');
  assert.ok(Date.now() - started < 2500, 'the old request kept running');
  ai.stopAll();
});

// --- Streaming answers, for notes ---

const delta = (text) => JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });

test('reads the text out of Claude Code\'s streaming events', () => {
  assert.equal(claudeStreamText(delta('<note')), '<note');
  assert.equal(claudeStreamText(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } })), '');
  // A subagent's text isn't the answer.
  assert.equal(claudeStreamText(JSON.stringify({ ...JSON.parse(delta('x')), parent_tool_use_id: 'toolu_1' })), '');
  assert.equal(claudeStreamText('{"type":"stream_event", text_delta broken'), '');
  assert.equal(claudeStreamText('plain text'), '');
  const args = programFor('claude', os.tmpdir()).complete('system', { stream: true });
  for (const flag of ['stream-json', '--verbose', '--include-partial-messages']) assert.ok(args.includes(flag), flag);
  assert.ok(!programFor('claude', os.tmpdir()).complete('system').includes('stream-json'));
});

// A stand-in for Claude Code that prints `script`'s output; always signed in.
function streamingStandIn(dir, script, { streams = true } = {}) {
  return {
    bin: process.execPath,
    home: path.join(dir, 'home'),
    workDir: path.join(dir, 'work'),
    env: {},
    status: ['-e', 'console.log("in")'],
    signIn: () => ['-e', ''],
    signInMethods: ['plan'],
    signOut: ['-e', ''],
    complete: () => ['-e', script],
    streams,
    streamText: claudeStreamText,
    parseStatus: () => ({ signedIn: true, account: '', plan: '', via: '' }),
    parseResult: (out) => parseClaudeResult(out.stdout),
  };
}

test('a notes request streams the answer as it is written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-'));
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '<note>Hello there</note>', modelUsage: { 'claude-haiku-5-5': {} } });
  // Pieces arrive over time, and one line is split across two writes.
  const script = `
    const lines = ${JSON.stringify([delta('<note>'), delta('Hello'), delta(' there</note>')])};
    const out = (t) => process.stdout.write(t);
    setTimeout(() => out(lines[0] + '\\n'), 20);
    setTimeout(() => out(lines[1].slice(0, 10)), 60);
    setTimeout(() => out(lines[1].slice(10) + '\\n' + lines[2] + '\\n'), 100);
    setTimeout(() => out(${JSON.stringify(result)} + '\\n'), 140);`;
  const ai = createAi({ dataDir: dir, openExternal: async () => {}, programs: { claude: streamingStandIn(dir, script) } });
  await ai.refresh('claude');
  const pieces = [];
  const answer = await ai.complete('claude', { system: 's', prompt: 'p', onText: (t) => pieces.push(t) });
  assert.deepEqual(pieces, ['<note>', 'Hello', ' there</note>']);
  assert.equal(answer.text, '<note>Hello there</note>');
  assert.equal(ai.notesAccount('openai'), 'claude', 'falls back to the account that is signed in');
  assert.equal(ai.notesAccount('claude'), 'claude');
  ai.stopAll();
});

test('a program that can\'t stream hands over its whole answer at the end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-'));
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'All of it', modelUsage: {} });
  const ai = createAi({ dataDir: dir, openExternal: async () => {}, programs: { claude: streamingStandIn(dir, `console.log(${JSON.stringify(result)})`, { streams: false }) } });
  await ai.refresh('claude');
  const pieces = [];
  await ai.complete('claude', { system: 's', prompt: 'p', onText: (t) => pieces.push(t) });
  assert.deepEqual(pieces, ['All of it']);
  ai.stopAll();
});

test('a notes request stops when it is cancelled', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-'));
  const ai = createAi({ dataDir: dir, openExternal: async () => {}, programs: { claude: streamingStandIn(dir, 'setTimeout(Object, 10000)') } });
  await ai.refresh('claude');
  const abort = new AbortController();
  const started = Date.now();
  const request = ai.complete('claude', { system: 's', prompt: 'p', onText: () => {}, signal: abort.signal });
  setTimeout(() => abort.abort(), 200);
  await assert.rejects(request, /Stopped/);
  assert.ok(Date.now() - started < 3000, 'the program kept running');
  ai.stopAll();
});

test('reads Antigravity sign-in status, URLs, and headless stream-json events', () => {
  assert.deepEqual(parseAntigravityStatus({ code: 0, stdout: 'Signed in as ada@example.com\n', stderr: '' }), {
    signedIn: true,
    account: 'ada@example.com',
    plan: '',
    via: '',
  });
  assert.deepEqual(parseAntigravityStatus({ code: 0, stdout: '', stderr: '' }), { signedIn: true, account: '', plan: '', via: '' });
  assert.deepEqual(parseAntigravityStatus({ code: 1, stdout: '', stderr: 'Error: not signed in\n' }), { signedIn: false });
  assert.deepEqual(parseAntigravityStatus({ code: 1, stdout: '', stderr: 'Error: Please sign in to view account usage.\n' }), { signedIn: false });
  assert.equal(parseAntigravityStatus({ code: 2, stdout: '', stderr: 'boom\n' }), null);

  const googleUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=x&state=y';
  assert.equal(findSignInUrl(`Open this URL:\n  ${googleUrl}\n`), googleUrl);

  const agy = programFor('antigravity', os.tmpdir());
  assert.deepEqual(agy.status, ['login', '--status']);
  assert.deepEqual(agy.signIn('plan'), ['login']);
  assert.deepEqual(agy.signOut, ['logout']);
  const args = agy.complete('system');
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(args.includes('gemini-4-hydrogen'));
  assert.deepEqual(JSON.parse(agy.formatInput('sys', 'user prompt')), {
    event: 'user',
    message: { content: 'sys\n\nuser prompt' },
  });

  const active = JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: '<note>' } });
  const done = JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE', text_delta: '<note>ok</note>' } });
  const init = JSON.stringify({ event: 'init', init: { model: 'gemini-4-hydrogen' } });
  const result = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '<note>ok</note>\n' } });
  assert.equal(antigravityStreamText(active), '<note>');
  assert.equal(antigravityStreamText(done), '');
  assert.deepEqual(parseAntigravityEvents(`${init}\n${active}\n${done}\n${result}\n`), {
    text: '<note>ok</note>',
    model: 'gemini-4-hydrogen',
  });
  assert.throws(
    () => parseAntigravityEvents(`${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'quota exceeded' } })}\n`),
    /quota exceeded/,
  );
  // findAntigravity returns a file path when agy is installed, or null otherwise.
  const bin = findAntigravity();
  assert.ok(bin === null || fs.statSync(bin).isFile());
});

test('streams Antigravity notes and detects manual code prompts during sign-in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-agy-'));
  const agyStandIn = {
    bin: process.execPath,
    home: path.join(dir, 'home'),
    workDir: path.join(dir, 'work'),
    env: {},
    status: ['-e', 'process.exit(0)'],
    signIn: () => ['-e', 'console.log("https://accounts.google.com/o/oauth2/auth?state=1"); console.log("Paste the authorization code:"); process.stdin.once("data", () => process.exit(0));'],
    signInMethods: ['plan'],
    signOut: ['-e', 'process.exit(0)'],
    complete: () => ['-e', 'let s=""; process.stdin.on("data",d=>s+=d); process.stdin.on("end",()=>{ const msg=JSON.parse(s.trim()).message.content; console.log(JSON.stringify({event:"step_update",step_update:{step_type:"agent_response",state:"ACTIVE",text_delta:"Hi "}})); console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"Hi "+msg.split("\\n\\n")[1]}})); });'],
    formatInput: (system, prompt) => `${JSON.stringify({ event: 'user', message: { content: `${system}\n\n${prompt}` } })}\n`,
    streams: true,
    streamText: antigravityStreamText,
    parseStatus: (out) => parseAntigravityStatus(out),
    parseResult: (out) => parseAntigravityEvents(out.stdout),
  };
  const ai = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: agyStandIn } });
  await ai.refresh('antigravity');
  assert.equal(ai.status().antigravity.state, 'signed-in');
  assert.equal(ai.notesAccount('antigravity'), 'antigravity');

  const pieces = [];
  const answer = await ai.complete('antigravity', { system: 'sys', prompt: 'there', onText: (t) => pieces.push(t) });
  assert.deepEqual(pieces, ['Hi ', 'there']);
  assert.equal(answer.text, 'Hi there');

  // Sign-in detects Google URL and manual code prompt, and submits the code on stdin.
  const opened = [];
  const aiSignIn = createAi({
    dataDir: dir,
    openExternal: async (url) => opened.push(url),
    programs: { antigravity: agyStandIn },
  });
  aiSignIn.signIn('antigravity');
  for (let i = 0; i < 40 && !aiSignIn.status().antigravity.needsCode; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(aiSignIn.status().antigravity.canOpenPage, true);
  assert.equal(aiSignIn.status().antigravity.needsCode, true);
  assert.equal((await aiSignIn.openSignInPage('antigravity')).ok, true);
  assert.match(opened[0], /^https:\/\/accounts\.google\.com\//);
  assert.equal(aiSignIn.submitCode('antigravity', 'auth-code-123').ok, true);
  for (let i = 0; i < 40 && aiSignIn.status().antigravity.state !== 'signed-in'; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(aiSignIn.status().antigravity.state, 'signed-in');

  ai.stopAll();
  aiSignIn.stopAll();
});

test('Antigravity falls back to agy usage when an older CLI rejects login --status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-old-agy-'));
  const oldAgySignedIn = {
    bin: process.execPath,
    home: path.join(dir, 'home'),
    workDir: path.join(dir, 'work'),
    env: {},
    status: ['-e', 'console.error("Error: unexpected argument \\"login\\".\\nPrompts are read only from -p/--print, -i/--prompt-interactive, or stdin, so this argument would have been ignored."); process.exit(1);'],
    statusFallback: ['-e', 'console.log("Model quota for alice@example.com: 100%"); process.exit(0);'],
    signIn: () => ['-e', 'process.exit(1)'],
    signInMethods: ['plan'],
    signOut: ['-e', 'process.exit(0)'],
    complete: () => ['-e', 'process.exit(0)'],
    parseStatus: (out) => parseAntigravityStatus(out),
    parseResult: (out) => ({ text: out.stdout, model: '' }),
  };
  const aiSignedIn = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: oldAgySignedIn } });
  await aiSignedIn.refresh('antigravity');
  assert.equal(aiSignedIn.status().antigravity.state, 'signed-in');
  assert.equal(aiSignedIn.status().antigravity.account, 'alice@example.com');

  // The student's own agy, which `agy update` couldn't update.
  const oldAgySignedOut = {
    ...oldAgySignedIn,
    statusFallback: ['-e', 'console.error("Error: Please sign in to view account usage."); process.exit(1);'],
    signIn: () => oldAgySignedIn.status,
    update: ['-e', 'process.exit(1)'],
  };
  const aiSignedOut = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: oldAgySignedOut } });
  await aiSignedOut.refresh('antigravity');
  assert.equal(aiSignedOut.status().antigravity.state, 'signed-out');

  aiSignedOut.signIn('antigravity');
  for (let i = 0; i < 40 && ['signing-in', 'checking'].includes(aiSignedOut.status().antigravity.state); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  await new Promise((r) => setTimeout(r, 10));
  assert.match(aiSignedOut.status().antigravity.message, /agy update/i);

  // The copy TNoteTaker downloaded doesn't update itself: the app has to be updated.
  const bundledSignedOut = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: { ...oldAgySignedOut, update: null } } });
  await bundledSignedOut.refresh('antigravity');
  bundledSignedOut.signIn('antigravity');
  for (let i = 0; i < 40 && !bundledSignedOut.status().antigravity.message; i++) await new Promise((r) => setTimeout(r, 25));
  assert.match(bundledSignedOut.status().antigravity.message, /came with TNoteTaker.*Update TNoteTaker/);

  aiSignedIn.stopAll();
  aiSignedOut.stopAll();
  bundledSignedOut.stopAll();
});

test('cancelling during agy update stops it, and a failed retry after update settles cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tnt-ai-retry-'));
  const oldErr = 'console.error("Error: unexpected argument \\"login\\"."); process.exit(1);';
  let signInCalls = 0;
  const retryFails = {
    bin: process.execPath,
    home: path.join(dir, 'home'),
    workDir: path.join(dir, 'work'),
    env: {},
    status: ['-e', oldErr],
    statusFallback: ['-e', 'console.error("Error: Please sign in"); process.exit(1);'],
    signIn: () => {
      signInCalls++;
      // First attempt rejects `login`; second attempt fails to spawn so retry.done rejects.
      if (signInCalls === 1) return ['-e', oldErr];
      retryFails.bin = path.join(dir, 'no-such-agy');
      return ['login'];
    },
    signInMethods: ['plan'],
    signOut: ['-e', 'process.exit(0)'],
    complete: () => ['-e', 'process.exit(0)'],
    update: ['-e', 'process.exit(0)'],
    parseStatus: (out) => parseAntigravityStatus(out),
    parseResult: () => ({ text: '', model: '' }),
  };
  const aiRetry = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: retryFails } });
  await aiRetry.refresh('antigravity');
  aiRetry.signIn('antigravity');
  for (let i = 0; i < 80 && ['signing-in', 'checking'].includes(aiRetry.status().antigravity.state); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.notEqual(aiRetry.status().antigravity.state, 'signing-in');
  assert.match(aiRetry.status().antigravity.message, /Couldn't start sign-in/);
  aiRetry.stopAll();

  const flag = path.join(dir, 'update-started');
  const slowUpdate = {
    bin: process.execPath,
    home: path.join(dir, 'home2'),
    workDir: path.join(dir, 'work2'),
    env: {},
    status: ['-e', oldErr],
    statusFallback: ['-e', 'console.error("Error: Please sign in"); process.exit(1);'],
    signIn: () => ['-e', oldErr],
    signInMethods: ['plan'],
    signOut: ['-e', 'process.exit(0)'],
    complete: () => ['-e', 'process.exit(0)'],
    update: ['-e', `require('fs').writeFileSync(${JSON.stringify(flag)}, '1'); setInterval(() => {}, 1000);`],
    parseStatus: (out) => parseAntigravityStatus(out),
    parseResult: () => ({ text: '', model: '' }),
  };
  const aiCancel = createAi({ dataDir: dir, openExternal: async () => {}, programs: { antigravity: slowUpdate } });
  await aiCancel.refresh('antigravity');
  aiCancel.signIn('antigravity');
  for (let i = 0; i < 80 && !fs.existsSync(flag); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(fs.existsSync(flag));
  aiCancel.cancelSignIn('antigravity');
  for (let i = 0; i < 80 && ['signing-in', 'checking'].includes(aiCancel.status().antigravity.state); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(aiCancel.status().antigravity.state, 'signed-out');
  assert.equal(aiCancel.status().antigravity.message, '');
  aiCancel.stopAll();
});
