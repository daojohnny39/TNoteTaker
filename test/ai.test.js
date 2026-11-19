'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const {
  findClaude,
  findCodex,
  findSignInUrl,
  parseClaudeResult,
  parseClaudeStatus,
  parseCodexEvents,
  parseCodexStatus,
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
  const viaKey = parseClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: 'api_key' }));
  assert.equal(viaKey.signedIn, true);
  assert.match(viaKey.via, /API key/);
  assert.equal(parseClaudeStatus('Not JSON'), null);
  assert.equal(parseClaudeStatus('null'), null);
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
