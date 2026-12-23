const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// data.js reads the home directory when it is loaded
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codbash-convert-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
const { convertSession } = require('../src/convert');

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
