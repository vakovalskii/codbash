const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// data.js reads the home directory when it is loaded
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codbash-convert-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { convertSession } = require('../src/convert');
const { findSessionFile } = require('../src/data');
const { deserializeSession } = require('../src/cloud');

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

let count = 0;
function codexSession(cwd) {
  const id = `019d54ed-0000-7000-8000-${String(++count).padStart(12, '0')}`;
  const dir = path.join(home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`), [
    { type: 'session_meta', payload: { id, cwd } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
  ].map(entry => JSON.stringify(entry)).join('\n'));
  return id;
}

// Claude Code's naming rule, for paths short enough not to be cut
const folderFor = cwd => cwd.replace(/[^a-zA-Z0-9]/g, '-');
const folderOf = result => path.basename(path.dirname(result.target.file));

test('converted session goes into the folder Claude Code uses for its cwd', () => {
  const cwd = path.join(home, 'my app_v2 (old).проект');
  fs.mkdirSync(cwd);
  for (const project of [cwd, '']) {
    assert.equal(folderOf(convertSession(codexSession(cwd), project, 'claude')), folderFor(cwd));
  }
});

test('long project paths are cut and hashed, and codbash still finds the session', () => {
  const cwd = '/work/' + 'a'.repeat(250);
  const result = convertSession(codexSession(cwd), '', 'claude');
  // suffix computed with _simple_hash from anthropics/claude-agent-sdk-python
  assert.equal(folderOf(result), `-work-${'a'.repeat(194)}-58fult`);
  assert.equal(findSessionFile(result.target.sessionId, cwd).file, result.target.file);
});

test('a symlinked cwd is resolved, as Claude Code would see it', { skip: process.platform === 'win32' }, () => {
  const real = path.join(home, 'real-project');
  const link = path.join(home, 'linked-project');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  assert.equal(folderOf(convertSession(codexSession(link), '', 'claude')), folderFor(real));
});

test('a decomposed cwd is recomposed on macOS', { skip: process.platform !== 'darwin' }, () => {
  const cwd = '/work/\u0438\u0306';
  assert.equal(folderOf(convertSession(codexSession(cwd), '', 'claude')), '-work--');
});

test('a cloud session remapped to a local checkout goes into its Claude Code folder', () => {
  const cwd = path.join(home, 'cloud_checkout v2');
  fs.mkdirSync(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/user/repo.git'], { cwd });
  codexSession(cwd);

  const result = deserializeSession({
    agent: 'claude',
    sessionId: '019d54ed-0000-7000-8000-00000000c10d',
    gitRemote: 'github.com/user/repo',
    messages: [{ type: 'user', message: { role: 'user', content: 'hello' } }],
  });

  assert.equal(path.basename(path.dirname(result.file)), folderFor(cwd));
});
