const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, execFileSync, exec, execFile } = require('child_process');
const { promisify } = require('util');
const _execAsync = promisify(exec);
const _execFileAsync = promisify(execFile);
const { atomicWriteJson } = require('./atomic');

// ── Constants ──────────────────────────────────────────────

function normalizeProjectPath(value) {
  if (!value || typeof value !== 'string') return value || '';
  let normalized = value.trim();
  if (!normalized) return '';
  if (/^\\\\\?\\UNC\\/i.test(normalized)) {
    normalized = '\\\\' + normalized.slice(8);
  } else if (/^\\\\\?\\[A-Za-z]:\\/i.test(normalized)) {
    normalized = normalized.slice(4);
  }
  return normalized;
}

function parseWslDistroList(raw) {
  const text = Buffer.isBuffer(raw)
    ? raw.toString('utf16le').replace(/^\uFEFF/, '')
    : String(raw || '').replace(/\0/g, '').replace(/^\uFEFF/, '');
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function getWslDistroList(execFileSyncImpl = execFileSync) {
  try {
    return parseWslDistroList(execFileSyncImpl('wsl.exe', ['-l', '-q'], {
      encoding: 'buffer',
      timeout: 3000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }));
  } catch {
    return [];
  }
}

function getRunningWslDistroSet(execFileSyncImpl = execFileSync) {
  try {
    return new Set(parseWslDistroList(execFileSyncImpl('wsl.exe', ['--list', '--quiet', '--running'], {
      encoding: 'buffer',
      timeout: 3000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })));
  } catch {
    return null;
  }
}

function filterWslDistrosForProcessScan(distros, runningDistros) {
  if (!Array.isArray(distros) || distros.length === 0) return [];
  if (!(runningDistros instanceof Set)) return [];
  return distros.filter((distro) => runningDistros.has(distro));
}

function buildWslUncPath(distro, linuxPath) {
  if (!distro || !linuxPath || !linuxPath.startsWith('/')) return '';
  return '\\\\wsl$\\' + distro + linuxPath.replace(/\//g, '\\');
}

function detectWindowsWslHomes({
  platform = process.platform,
  execFileSyncImpl = execFileSync,
  fsImpl = fs,
  getDistroList = getWslDistroList,
  getRunningDistroSet = getRunningWslDistroSet,
} = {}) {
  if (platform !== 'win32') return [];
  const homes = [];
  const distros = filterWslDistrosForProcessScan(
    getDistroList(execFileSyncImpl),
    getRunningDistroSet(execFileSyncImpl)
  );
  for (const distro of distros) {
    try {
      const linuxHome = String(execFileSyncImpl('wsl.exe', ['-d', distro, 'sh', '-c', 'printf %s "$HOME"'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }) || '').trim();
      if (!linuxHome || !linuxHome.startsWith('/')) continue;
      const uncHome = buildWslUncPath(distro, linuxHome);
      if (!uncHome) continue;
      const hasRelevantAgentData = [
        path.join(uncHome, '.claude'),
        path.join(uncHome, '.codex'),
        path.join(uncHome, '.cursor'),
        path.join(uncHome, '.local', 'share', 'opencode'),
        path.join(uncHome, '.pi'),
        path.join(uncHome, '.omp'),
      ].some((candidate) => fsImpl.existsSync(candidate));
      if (hasRelevantAgentData) homes.push(uncHome);
    } catch {}
  }
  return homes;
}

// Detect cross-OS homes for session data access
function detectHomes() {
  const homes = [];
  const seen = new Set();
  const addHome = (home) => {
    let normalized = normalizeProjectPath(home);
    if (!normalized) return;
    // Resolve symlinks so the HOME-as-gitRoot guard later compares apples to
    // apples — on macOS /var → /private/var, on Docker $HOME is often a symlink.
    try { normalized = fs.realpathSync(normalized); } catch {}
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return;
    seen.add(key);
    homes.push(normalized);
  };

  addHome(os.homedir());
  // WSL: also check Windows-side home dirs
  if (process.platform === 'linux' && fs.existsSync('/mnt/c/Users')) {
    try {
      const winUser = execSync('cmd.exe /C "echo %USERPROFILE%" 2>/dev/null', { encoding: 'utf8', timeout: 3000 }).trim();
      if (winUser && winUser.includes('\\')) {
        // Convert C:\Users\foo to /mnt/c/Users/foo
        const drive = winUser[0].toLowerCase();
        const winPath = '/mnt/' + drive + winUser.slice(2).replace(/\\/g, '/');
        if (fs.existsSync(winPath)) addHome(winPath);
      }
    } catch {
      // Fallback: scan /mnt/c/Users/ for directories with .claude
      try {
        for (const u of fs.readdirSync('/mnt/c/Users')) {
          const candidate = '/mnt/c/Users/' + u;
          if (
            fs.existsSync(path.join(candidate, '.claude')) ||
            fs.existsSync(path.join(candidate, '.codex')) ||
            fs.existsSync(path.join(candidate, '.cursor'))
          ) addHome(candidate);
        }
      } catch {}
    }
  }
  if (process.platform === 'win32') {
    for (const home of detectWindowsWslHomes()) addHome(home);
  }
  return homes;
}

const ALL_HOMES = detectHomes();
const IS_WSL = ALL_HOMES.length > 1;

const CLAUDE_DIR = path.join(ALL_HOMES[0], '.claude');
const CODEX_DIR = path.join(ALL_HOMES[0], '.codex');
const QWEN_DIR = path.join(ALL_HOMES[0], '.qwen');
const OPENCODE_DB = path.join(ALL_HOMES[0], '.local', 'share', 'opencode', 'opencode.db');
const PI_CONFIG_DIR_NAME = process.env.PI_CONFIG_DIR || '.pi';
const OMP_CONFIG_DIR_NAME = process.env.OMP_CONFIG_DIR || '.omp';
const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(ALL_HOMES[0], PI_CONFIG_DIR_NAME, 'agent');
const OMP_AGENT_DIR = process.env.OMP_CODING_AGENT_DIR || path.join(ALL_HOMES[0], OMP_CONFIG_DIR_NAME, 'agent');
const PI_SESSIONS_DIR = path.join(PI_AGENT_DIR, 'sessions');
const OMP_SESSIONS_DIR = path.join(OMP_AGENT_DIR, 'sessions');
const KIRO_DB = path.join(ALL_HOMES[0], 'Library', 'Application Support', 'kiro-cli', 'data.sqlite3');
const KIRO_SESSIONS_DIR = path.join(ALL_HOMES[0], '.kiro', 'sessions', 'cli');
const COPILOT_SESSION_DIR = path.join(ALL_HOMES[0], '.copilot', 'session-state');
const COPILOT_JB_DIR = path.join(ALL_HOMES[0], '.copilot', 'jb');
const KILO_DB = path.join(ALL_HOMES[0], '.local', 'share', 'kilo', 'kilo.db');
const CURSOR_DIR = path.join(ALL_HOMES[0], '.cursor');
const CURSOR_PROJECTS = path.join(CURSOR_DIR, 'projects');
const CURSOR_CHATS = path.join(CURSOR_DIR, 'chats');
// Cursor global DB path varies by OS: macOS ~/Library/Application Support, Linux ~/.config, Windows %APPDATA%
const CURSOR_APP_DATA = process.platform === 'darwin'
  ? path.join(ALL_HOMES[0], 'Library', 'Application Support', 'Cursor')
  : process.platform === 'win32'
    ? path.join(ALL_HOMES[0], 'AppData', 'Roaming', 'Cursor')
    : path.join(ALL_HOMES[0], '.config', 'Cursor');
const CURSOR_GLOBAL_DB = path.join(CURSOR_APP_DATA, 'User', 'globalStorage', 'state.vscdb');
const CURSOR_WORKSPACE_STORAGE = path.join(CURSOR_APP_DATA, 'User', 'workspaceStorage');
// VS Code storage for Copilot Chat sessions (same path structure as Cursor but for Code)
const VSCODE_APP_DATA = process.platform === 'darwin'
  ? path.join(ALL_HOMES[0], 'Library', 'Application Support', 'Code')
  : process.platform === 'win32'
    ? path.join(ALL_HOMES[0], 'AppData', 'Roaming', 'Code')
    : path.join(ALL_HOMES[0], '.config', 'Code');
const VSCODE_WORKSPACE_STORAGE = path.join(VSCODE_APP_DATA, 'User', 'workspaceStorage');
const HISTORY_FILE = path.join(CLAUDE_DIR, 'history.jsonl');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

// Scan Claude desktop app's local-agent-mode-sessions for embedded .claude dirs
// Structure: ~/Library/Application Support/Claude/local-agent-mode-sessions/<id>/<id>/local_<id>/.claude/
function detectLocalAgentModeClaudeDirs() {
  const result = [];
  if (process.platform !== 'darwin') return result;
  const baseDir = path.join(ALL_HOMES[0], 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions');
  if (!fs.existsSync(baseDir)) return result;
  try {
    for (const a of fs.readdirSync(baseDir)) {
      const aDir = path.join(baseDir, a);
      if (!fs.statSync(aDir).isDirectory()) continue;
      for (const b of fs.readdirSync(aDir)) {
        const bDir = path.join(aDir, b);
        if (!fs.statSync(bDir).isDirectory()) continue;
        for (const c of fs.readdirSync(bDir)) {
          const cDir = path.join(bDir, c);
          if (!fs.statSync(cDir).isDirectory()) continue;
          const claudeDir = path.join(cDir, '.claude');
          if (fs.existsSync(claudeDir)) result.push(claudeDir);
        }
      }
    }
  } catch {}
  return result;
}

// On WSL, collect all alternative data dirs
const EXTRA_CLAUDE_DIRS = [
  ...ALL_HOMES.slice(1).map(h => path.join(h, '.claude')).filter(d => fs.existsSync(d)),
  ...detectLocalAgentModeClaudeDirs(),
];
const EXTRA_CODEX_DIRS = ALL_HOMES.slice(1).map(h => path.join(h, '.codex')).filter(d => fs.existsSync(d));
const EXTRA_QWEN_DIRS = ALL_HOMES.slice(1).map(h => path.join(h, '.qwen')).filter(d => fs.existsSync(d));
const EXTRA_PI_AGENT_DIRS = process.env.PI_CODING_AGENT_DIR ? [] : ALL_HOMES.slice(1).map(h => path.join(h, '.pi', 'agent')).filter(d => fs.existsSync(d));
const EXTRA_OMP_AGENT_DIRS = process.env.OMP_CODING_AGENT_DIR ? [] : ALL_HOMES.slice(1).map(h => path.join(h, '.omp', 'agent')).filter(d => fs.existsSync(d));
const EXTRA_CURSOR_DIRS = ALL_HOMES.slice(1).map(h => path.join(h, '.cursor')).filter(d => fs.existsSync(d));

// Extra OpenCode/Kiro DBs on Windows side
const EXTRA_OPENCODE_DBS = ALL_HOMES.slice(1).map(h => path.join(h, 'AppData', 'Local', 'opencode', 'opencode.db')).filter(d => fs.existsSync(d));
const EXTRA_KIRO_DBS = ALL_HOMES.slice(1).map(h => path.join(h, 'AppData', 'Roaming', 'kiro-cli', 'data.sqlite3')).filter(d => fs.existsSync(d));
const EXTRA_KILO_DBS = ALL_HOMES.slice(1).map(h => path.join(h, 'AppData', 'Local', 'kilo', 'kilo.db')).filter(d => fs.existsSync(d));

if (IS_WSL) {
  console.log('  \x1b[36m[WSL]\x1b[0m Also scanning Windows host homes:', ALL_HOMES.slice(1).join(', '));
  if (EXTRA_CLAUDE_DIRS.length) console.log('  \x1b[36m[WSL]\x1b[0m Windows-side Claude dirs:', EXTRA_CLAUDE_DIRS.join(', '));
  if (EXTRA_CODEX_DIRS.length) console.log('  \x1b[36m[WSL]\x1b[0m Windows-side Codex dirs:', EXTRA_CODEX_DIRS.join(', '));
  if (EXTRA_QWEN_DIRS.length) console.log('  \x1b[36m[WSL]\x1b[0m Windows-side Qwen dirs:', EXTRA_QWEN_DIRS.join(', '));
  if (EXTRA_PI_AGENT_DIRS.length) console.log('  \x1b[36m[WSL]\x1b[0m Windows-side Pi dirs:', EXTRA_PI_AGENT_DIRS.join(', '));
  if (EXTRA_OMP_AGENT_DIRS.length) console.log('  \x1b[36m[WSL]\x1b[0m Windows-side OhMyPi dirs:', EXTRA_OMP_AGENT_DIRS.join(', '));
  if (EXTRA_CURSOR_DIRS.length) console.log('  \x1b[36m[WSL]\x1b[0m Windows-side Cursor dirs:', EXTRA_CURSOR_DIRS.join(', '));
}

// ── Helpers ────────────────────────────────────────────────

// Read file lines handling \r\n (Windows/WSL)
function readLines(filePath) {
  return fs.readFileSync(filePath, 'utf8').split('\n').map(l => l.replace(/\r$/, '')).filter(Boolean);
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return NaN;
    if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
    return Date.parse(trimmed);
  }
  return NaN;
}

// Epoch seconds stay below this cutoff until 2286; millisecond epochs are larger.
const EPOCH_SECONDS_CUTOFF = 10000000000;

function normalizeTimestampMs(ts) {
  if (!Number.isFinite(ts)) return NaN;
  return ts > 0 && ts < EPOCH_SECONDS_CUTOFF ? ts * 1000 : ts;
}

function parseTimestampMs(value) {
  return normalizeTimestampMs(parseTimestamp(value));
}

function parseEntryTimestampMs(entry) {
  if (!entry || typeof entry !== 'object') return NaN;
  const timestampTs = parseTimestampMs(entry.timestamp);
  if (Number.isFinite(timestampTs) && timestampTs > 0) return timestampTs;
  const fallbackTs = parseTimestampMs(entry.ts);
  return Number.isFinite(fallbackTs) && fallbackTs > 0 ? fallbackTs : NaN;
}

function shortenHomePath(value, homes = ALL_HOMES) {
  value = normalizeProjectPath(value);
  if (!value || typeof value !== 'string') return value || '';
  const valueLower = value.toLowerCase();
  for (const homeRaw of homes) {
    const variants = [];
    const normalizedHome = normalizeProjectPath(homeRaw);
    if (normalizedHome) variants.push(normalizedHome);
    const wslMatch = normalizedHome && normalizedHome.match(/^\/mnt\/([a-z])\/(.*)$/i);
    if (wslMatch) {
      variants.push(wslMatch[1].toUpperCase() + ':\\' + wslMatch[2].replace(/\//g, '\\'));
    }
    const uncWslMatch = normalizedHome && normalizedHome.match(/^\\\\wsl\$\\[^\\]+\\(.+)$/i);
    if (uncWslMatch) {
      variants.push('/' + uncWslMatch[1].replace(/\\/g, '/'));
    }
    for (const home of variants) {
      const homeLower = home.toLowerCase();
      if (valueLower === homeLower) return '~';
      if (valueLower.startsWith(homeLower)) {
        const nextChar = value.charAt(home.length);
        if (nextChar !== '\\' && nextChar !== '/') continue;
        return '~' + value.slice(home.length);
      }
    }
  }
  return value;
}

// Returns a human-readable project label for analytics displays.
// "/Users/x/code/codbash" -> "codbash"; "~/code/foo" -> "foo"; "$HOME" -> "(home)"; empty -> "unknown".
// Same basename from different paths collide intentionally (accepted in SDD).
function displayProject(s, homes = ALL_HOMES) {
  if (!s || typeof s !== 'object') return 'unknown';
  let raw = s.project || s.project_short || '';
  if (typeof raw !== 'string') return 'unknown';
  raw = raw.trim();
  if (!raw) return 'unknown';
  if (raw === '~') return '(home)';
  const homeList = Array.isArray(homes) && homes.length ? homes : [os.homedir()];
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    const tail = raw.slice(2);
    if (!tail) return '(home)';
    raw = path.join(homeList[0], tail);
  }
  const normalized = normalizeProjectPath(raw);
  for (const homeRaw of homeList) {
    const home = normalizeProjectPath(homeRaw);
    if (home && normalized.toLowerCase() === home.toLowerCase()) return '(home)';
  }
  // Strip trailing slash before basename to avoid empty result on "/foo/bar/"
  const trimmed = normalized.replace(/[\\/]+$/, '');
  // Handle Windows-style paths even on POSIX (path.basename treats them as one segment)
  const lastWin = trimmed.lastIndexOf('\\');
  const lastUnix = trimmed.lastIndexOf('/');
  const lastSep = Math.max(lastWin, lastUnix);
  const base = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
  return base || 'unknown';
}

// OpenCode built-in tools that should NOT be treated as MCP servers
const OPENCODE_BUILTIN_TOOLS = new Set([
  'read', 'write', 'edit', 'bash', 'glob', 'grep', 'task', 'todowrite',
  'delegate_task', 'apply_patch', 'webfetch', 'websearch', 'slashcommand',
  'question', 'background_task', 'background_output', 'background_cancel',
  'lsp_diagnostics', 'ast_grep_search', 'ast_grep_replace', 'session_read',
  'skill', 'skill_mcp', 'call_omo_agent',
]);

const KILO_BUILTIN_TOOLS = new Set([
  'read', 'write', 'edit', 'bash', 'glob', 'grep', 'task', 'todowrite',
  'delegate_task', 'apply_patch', 'webfetch', 'websearch', 'slashcommand',
  'question', 'background_task', 'background_output', 'background_cancel',
  'lsp_diagnostics', 'ast_grep_search', 'ast_grep_replace', 'session_read',
  'skill', 'skill_mcp', 'call_omo_agent',
]);

// OpenCode tool names like "chrome-devtools_take_screenshot" → server "chrome-devtools"
// Returns null if it's a built-in tool, otherwise the server name (first segment).
function parseOpenCodeMcpServer(toolName) {
  if (!toolName || OPENCODE_BUILTIN_TOOLS.has(toolName)) return null;
  const idx = toolName.indexOf('_');
  if (idx <= 0) return null;
  return toolName.slice(0, idx);
}

function parseKiloMcpServer(toolName) {
  if (!toolName || KILO_BUILTIN_TOOLS.has(toolName)) return null;
  const idx = toolName.indexOf('_');
  if (idx <= 0) return null;
  return toolName.slice(0, idx);
}

// Disk cache for parsed Claude session files (keyed by path + mtime + size)
const PARSED_CACHE_FILE = path.join(os.tmpdir(), 'codbash-parsed-cache.json');
let _parsedDiskCache = null;
let _parsedDiskCacheDirty = false;
// Reverse index: file path -> cache key (avoids repeated fs.statSync)
const _fileCacheKeyIndex = {};

function _loadParsedDiskCache() {
  if (_parsedDiskCache) return;
  try {
    if (fs.existsSync(PARSED_CACHE_FILE)) {
      _parsedDiskCache = JSON.parse(fs.readFileSync(PARSED_CACHE_FILE, 'utf8'));
    }
  } catch {}
  if (!_parsedDiskCache) _parsedDiskCache = {};
}

function _saveParsedDiskCache() {
  if (!_parsedDiskCacheDirty || !_parsedDiskCache) return;
  try {
    atomicWriteJson(PARSED_CACHE_FILE, _parsedDiskCache);
    _parsedDiskCacheDirty = false;
  } catch {}
}

// Check if a user message is a real human prompt (not tool_result from agent loop)
function isRealUserPrompt(entry) {
  if (entry.type !== 'user') return false;
  const content = entry.message?.content;
  // tool_result: auto-generated by agent loop (sub-agents, tool responses)
  if (Array.isArray(content) && content.length > 0 && content[0].type === 'tool_result') return false;
  return true;
}

function parseMcpToolName(toolName) {
  if (!toolName || !toolName.startsWith('mcp__')) return null;
  const parts = toolName.split('__');
  if (parts.length < 3) return null;
  return {
    type: 'mcp',
    server: parts[1],
    tool: parts.slice(2).join('__'),
  };
}

function extractQwenText(parts, options) {
  options = options || {};
  if (!Array.isArray(parts)) return '';

  const lines = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.thought && !options.includeThoughts) continue;
    if (typeof part.text === 'string' && part.text.trim()) {
      lines.push(part.text.trim());
      continue;
    }
    if (options.includeToolResults && part.functionResponse) {
      const response = part.functionResponse.response;
      if (typeof response === 'string' && response.trim()) {
        lines.push(response.trim());
      } else if (response && typeof response.output === 'string' && response.output.trim()) {
        lines.push(response.output.trim());
      }
    }
  }

  return lines.join('\n').trim();
}

function extractQwenTools(parts) {
  if (!Array.isArray(parts)) return [];

  const tools = [];
  const seen = new Set();

  for (const part of parts) {
    if (!part || !part.functionCall || !part.functionCall.name) continue;
    const tool = parseMcpToolName(part.functionCall.name);
    if (!tool) continue;
    const key = tool.type + ':' + tool.server + ':' + tool.tool;
    if (seen.has(key)) continue;
    seen.add(key);
    tools.push(tool);
  }

  return tools;
}

function normalizeQwenUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;

  const promptTokens = rawUsage.promptTokenCount || rawUsage.inputTokenCount || 0;
  const outputTokens = rawUsage.candidatesTokenCount || rawUsage.outputTokenCount || 0;
  const cacheReadTokens = rawUsage.cachedContentTokenCount || 0;

  return {
    inputTokens: Math.max(0, promptTokens - cacheReadTokens),
    outputTokens: outputTokens,
    cacheReadTokens: cacheReadTokens,
    cacheCreateTokens: 0,
    totalTokens: rawUsage.totalTokenCount || (promptTokens + outputTokens),
    thoughtsTokens: rawUsage.thoughtsTokenCount || 0,
    toolTokens: rawUsage.toolTokenCount || 0,
  };
}

function listQwenSessionFiles(qwenDir) {
  const files = [];
  const projectsDir = path.join(qwenDir, 'projects');
  if (!fs.existsSync(projectsDir)) return files;

  const collectSessionFiles = (dir, depth) => {
    if (depth < 0 || !fs.existsSync(dir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectSessionFiles(full, depth - 1);
      } else if (entry.name.endsWith('.jsonl')) {
        files.push(full);
      }
    }
  };

  try {
    for (const projectKey of fs.readdirSync(projectsDir)) {
      const projectDir = path.join(projectsDir, projectKey);
      if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) continue;

      const chatDir = path.join(projectDir, 'chats');
      const sessionDir = path.join(projectDir, 'sessions');
      if (fs.existsSync(chatDir) || fs.existsSync(sessionDir)) {
        collectSessionFiles(chatDir, 0);
        collectSessionFiles(sessionDir, 0);
      } else {
        // Newer/older Qwen versions may move session JSONL files around.
        collectSessionFiles(projectDir, 2);
      }
    }
  } catch {}

  return files;
}

function parseQwenSessionFile(sessionFile) {
  if (!fs.existsSync(sessionFile)) return null;

  let stat;
  let lines;
  try {
    stat = fs.statSync(sessionFile);
    lines = readLines(sessionFile);
  } catch {
    return null;
  }

  let sessionId = path.basename(sessionFile, path.extname(sessionFile));
  let projectPath = '';
  let msgCount = 0;
  let userMsgCount = 0;
  let firstMsg = '';
  let firstTs = stat.mtimeMs;
  let lastTs = stat.mtimeMs;
  let model = '';
  const mcpSet = new Set();

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const ts = parseTimestamp(entry.timestamp || entry.ts);
      if (Number.isFinite(ts)) {
        if (ts < firstTs) firstTs = ts;
        if (ts > lastTs) lastTs = ts;
      }

      if (!sessionId && entry.sessionId) sessionId = entry.sessionId;
      if (!projectPath && entry.cwd) projectPath = entry.cwd;
      if (!model && typeof entry.model === 'string') model = entry.model;

      if (entry.type === 'assistant') {
        const tools = extractQwenTools(((entry.message || {}).parts));
        for (const tool of tools) mcpSet.add(tool.server);
      }

      if (entry.type !== 'user' && entry.type !== 'assistant') continue;
      const text = extractQwenText(((entry.message || {}).parts));
      if (!text || isSystemMessage(text)) continue;

      msgCount++;
      if (entry.type === 'user') userMsgCount++;
      if (!firstMsg) firstMsg = text.slice(0, 200);
    } catch {}
  }

  return {
    sessionId,
    projectPath,
    msgCount,
    userMsgCount,
    firstMsg,
    firstTs,
    lastTs,
    fileSize: stat.size,
    model,
    mcpServers: Array.from(mcpSet),
  };
}

function loadQwenDetail(sessionId, filePath, options) {
  options = options || {};
  const maxMessages = options.maxMessages || 0;
  const messages = [];

  if (!filePath || !fs.existsSync(filePath)) return { messages };

  let lines;
  try {
    lines = readLines(filePath);
  } catch {
    return { messages };
  }

  for (const line of lines) {
    if (maxMessages && messages.length >= maxMessages) break;
    try {
      const entry = JSON.parse(line);
      if (entry.type !== 'user' && entry.type !== 'assistant') continue;

      const parts = ((entry.message || {}).parts);
      const content = extractQwenText(parts);
      if (!content || isSystemMessage(content)) continue;

      const msg = {
        role: entry.type,
        content: content.slice(0, 2000),
        uuid: entry.uuid || '',
        timestamp: entry.timestamp || '',
        model: entry.type === 'assistant' ? (entry.model || '') : '',
      };

      if (entry.type === 'assistant') {
        const tools = extractQwenTools(parts);
        const usage = normalizeQwenUsage(entry.usageMetadata);
        if (tools.length > 0) msg.tools = tools;
        if (usage) msg.tokens = usage;
      }

      messages.push(msg);
    } catch {}
  }

  return { messages };
}

function scanQwenSessions(qwenDir) {
  const sessions = [];
  const files = listQwenSessionFiles(qwenDir);

  for (const filePath of files) {
    const summary = parseQwenSessionFile(filePath);
    if (!summary || !summary.sessionId) continue;

    const projectPath = summary.projectPath || '';
    sessions.push({
      id: summary.sessionId,
      tool: 'qwen',
      project: projectPath,
      project_short: projectPath ? projectPath.replace(os.homedir(), '~') : '',
      first_ts: summary.firstTs,
      last_ts: summary.lastTs,
      messages: summary.msgCount,
      first_message: summary.firstMsg || '',
      has_detail: true,
      file_size: summary.fileSize,
      detail_messages: summary.msgCount,
      user_messages: summary.userMsgCount || 0,
      model: summary.model || '',
      mcp_servers: summary.mcpServers || [],
      skills: [],
      _session_file: filePath,
      _qwen_dir: qwenDir,
    });
  }

  return sessions;
}

function listPiSessionFiles(agentDir) {
  const files = [];
  const sessionsDir = path.join(agentDir, 'sessions');
  if (!fs.existsSync(sessionsDir)) return files;

  function walk(dir, depth) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push(fullPath);
      } else if (entry.isDirectory() && depth < 3) {
        walk(fullPath, depth + 1);
      }
    }
  }

  walk(sessionsDir, 0);
  return files;
}

function extractPiText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';

  const lines = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string' && part.text.trim()) {
      lines.push(part.text.trim());
    } else if (typeof part.content === 'string' && part.content.trim()) {
      lines.push(part.content.trim());
    }
  }

  return lines.join('\n').trim();
}

function normalizePiUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number(usage.input) || 0;
  const outputTokens = Number(usage.output) || 0;
  const cacheReadTokens = Number(usage.cacheRead) || 0;
  const cacheCreateTokens = Number(usage.cacheWrite) || 0;
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens;
  const rawCost = usage.cost && typeof usage.cost === 'object' ? usage.cost.total : usage.cost;
  const totalCost = Number(rawCost);
  if (totalTokens === 0 && !Number.isFinite(totalCost)) return null;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    totalTokens,
    cost: Number.isFinite(totalCost) ? totalCost : null,
  };
}

const SAFE_PI_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;


function findPiSessionHeaderLine(lines) {
  for (let i = 0; i < Math.min(lines.length, 50); i++) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry && entry.type === 'session' && entry.id) return { header: entry, line: i };
    } catch {}
  }
  return { header: null, line: -1 };
}


function parsePiSessionFile(sessionFile) {
  if (!fs.existsSync(sessionFile)) return null;

  let stat;
  let lines;
  try {
    stat = fs.statSync(sessionFile);
    lines = readLines(sessionFile);
  } catch {
    return null;
  }
  if (lines.length === 0) return null;

  const foundHeader = findPiSessionHeaderLine(lines);
  const header = foundHeader.header;
  const headerLine = foundHeader.line;
  if (!header) return null;

  let sessionId = String(header.id);
  if (!SAFE_PI_SESSION_ID.test(sessionId)) return null;
  let projectPath = typeof header.cwd === 'string' ? header.cwd : '';
  let title = typeof header.title === 'string' ? header.title.trim().slice(0, 200) : '';
  if (!title) {
    for (let i = 0; i < headerLine; i++) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry && entry.type === 'title' && typeof entry.title === 'string' && entry.title.trim()) {
          title = entry.title.trim().slice(0, 200);
          break;
        }
      } catch {}
    }
  }
  let msgCount = 0;
  let userMsgCount = 0;
  let firstMsg = '';
  let firstTs = parseTimestamp(header.timestamp);
  let lastTs = firstTs;
  if (!Number.isFinite(firstTs)) firstTs = stat.mtimeMs;
  if (!Number.isFinite(lastTs)) lastTs = stat.mtimeMs;
  let model = '';
  let hasUsage = false;
  let explicitCost = false;

  for (let i = headerLine + 1; i < lines.length; i++) {
    try {
      const entry = JSON.parse(lines[i]);
      const ts = parseTimestamp(entry.timestamp || entry.ts);
      if (Number.isFinite(ts)) {
        if (ts < firstTs) firstTs = ts;
        if (ts > lastTs) lastTs = ts;
      }

      if (!projectPath && typeof entry.cwd === 'string') projectPath = entry.cwd;
      const msg = entry.message || {};
      if (!model && typeof entry.model === 'string') model = entry.model;
      if (!model && typeof msg.model === 'string') model = msg.model;

      if (entry.type !== 'message') continue;
      const role = msg.role || entry.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const text = extractPiText(msg.content !== undefined ? msg.content : entry.content);
      if (!text || isSystemMessage(text)) continue;

      msgCount++;
      if (role === 'user') userMsgCount++;
      if (!firstMsg && role === 'user') firstMsg = text.slice(0, 200);

      const usage = normalizePiUsage(msg.usage || entry.usage);
      if (usage) {
        hasUsage = true;
        if (usage.cost !== null) explicitCost = true;
      }
    } catch {}
  }

  return {
    sessionId,
    projectPath,
    title,
    msgCount,
    userMsgCount,
    firstMsg,
    firstTs,
    lastTs,
    fileSize: stat.size,
    model,
    hasUsage,
    explicitCost,
  };
}

function piResumeTarget(sessionFile) {
  if (typeof sessionFile === 'string' && sessionFile) return sessionFile;
  return '';
}

function loadPiDetail(sessionId, filePath, options) {
  options = options || {};
  const maxMessages = options.maxMessages || 0;
  const messages = [];
  if (!filePath || !fs.existsSync(filePath)) return { messages };

  let lines;
  try { lines = readLines(filePath); } catch { return { messages }; }

  const headerLine = findPiSessionHeaderLine(lines).line;
  for (let i = Math.max(headerLine + 1, 1); i < lines.length; i++) {
    if (maxMessages && messages.length >= maxMessages) break;
    try {
      const entry = JSON.parse(lines[i]);
      if (entry.type !== 'message') continue;
      const raw = entry.message || {};
      const role = raw.role || entry.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const content = extractPiText(raw.content !== undefined ? raw.content : entry.content);
      if (!content || isSystemMessage(content)) continue;

      const msg = {
        role,
        content: content.slice(0, 2000),
        uuid: entry.uuid || raw.id || '',
        timestamp: entry.timestamp || raw.timestamp || '',
        model: role === 'assistant' ? (raw.model || entry.model || '') : '',
      };
      const usage = normalizePiUsage(raw.usage || entry.usage);
      if (usage) msg.tokens = usage;
      messages.push(msg);
    } catch {}
  }

  return { messages };
}

function scanPiSessions(agentDir, variant) {
  const sessions = [];
  const files = listPiSessionFiles(agentDir);

  for (const filePath of files) {
    const summary = parsePiSessionFile(filePath);
    if (!summary || !summary.sessionId) continue;

    const projectPath = summary.projectPath || '';
    sessions.push({
      id: summary.sessionId,
      tool: 'pi',
      project: projectPath,
      project_short: projectPath ? projectPath.replace(os.homedir(), '~') : '',
      session_name: summary.title || '',
      first_ts: summary.firstTs,
      last_ts: summary.lastTs,
      messages: summary.msgCount,
      first_message: summary.firstMsg || '',
      has_detail: true,
      file_size: summary.fileSize,
      detail_messages: summary.msgCount,
      user_messages: summary.userMsgCount || 0,
      model: summary.model || '',
      mcp_servers: [],
      skills: [],
      _session_file: filePath,
      _pi_agent_dir: agentDir,
      agent_variant: variant || 'pi',
      _has_usage: summary.hasUsage,
      _has_explicit_cost: summary.explicitCost,
      resume_target: piResumeTarget(filePath),
    });
  }

  return sessions;
}

function parseClaudeSessionFile(sessionFile) {
  if (!fs.existsSync(sessionFile)) return null;

  let stat;
  try {
    stat = fs.statSync(sessionFile);
  } catch {
    return null;
  }

  // Check disk cache (keyed by file path + mtime + size)
  _loadParsedDiskCache();
  const cacheKey = sessionFile + '|' + stat.mtimeMs + '|' + stat.size;
  _fileCacheKeyIndex[sessionFile] = cacheKey;
  if (_parsedDiskCache[cacheKey]) return _parsedDiskCache[cacheKey];

  let lines;
  try {
    lines = readLines(sessionFile);
  } catch {
    return null;
  }
  let projectPath = '';
  let tool = 'claude';
  let msgCount = 0;
  let firstMsg = '';
  let customTitle = '';
  let firstTs = stat.mtimeMs;
  let lastTs = stat.mtimeMs;
  let userMsgCount = 0;     // real human prompts only
  let totalUserMsgs = 0;    // all user-type messages (including tool_result, sub-agents)
  let entrypointFound = false;
  let worktreeOriginalCwd = '';
  let lastRecap = '';
  const mcpSet = new Set();
  const skillSet = new Set();

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' || entry.type === 'assistant') msgCount++;
      if (entry.type === 'user') totalUserMsgs++;
      if (isRealUserPrompt(entry)) userMsgCount++;
      // entry.timestamp is an ISO 8601 string; firstTs/lastTs are ms numbers
      // (init'd to stat.mtimeMs). Comparing string<number is always NaN-false,
      // so normalize to ms first or the min/max never updates from the entries.
      var entryTs = parseEntryTimestampMs(entry);
      if (Number.isFinite(entryTs)) {
        if (entryTs < firstTs) firstTs = entryTs;
        if (entryTs > lastTs) lastTs = entryTs;
      }
      if (!projectPath && entry.type === 'user' && entry.cwd) {
        projectPath = entry.cwd;
      }
      // worktree-state is written by Claude Code when a session runs inside a git worktree.
      // originalCwd is the main checkout directory — safe to use in containers (no git needed).
      if (!worktreeOriginalCwd && entry.type === 'worktree-state' && entry.worktreeSession && entry.worktreeSession.originalCwd) {
        worktreeOriginalCwd = entry.worktreeSession.originalCwd;
      }
      if (!entrypointFound && entry.type === 'user' && entry.entrypoint) {
        entrypointFound = true;
        if (entry.entrypoint !== 'cli') tool = 'claude-ext';
      }
      if (entry.type === 'custom-title' && typeof entry.customTitle === 'string') {
        const title = entry.customTitle.trim();
        if (title) customTitle = title.slice(0, 200);
      }
      if (entry.type === 'system' && entry.subtype === 'away_summary') {
        const txt = (entry.content || '').trim();
        if (txt) lastRecap = txt.slice(0, 300);
      }
      if (!firstMsg && entry.type === 'user' && entry.message && entry.message.content) {
        const content = extractContent(entry.message.content).trim();
        if (content) firstMsg = content.slice(0, 200);
      }
      // MCP/Skill extraction from assistant tool_use blocks
      if (entry.type === 'assistant') {
        const aContent = (entry.message || {}).content;
        if (Array.isArray(aContent)) {
          for (const block of aContent) {
            if (!block || block.type !== 'tool_use') continue;
            const name = block.name || '';
            if (name.startsWith('mcp__')) {
              const parts = name.split('__');
              if (parts.length >= 3) mcpSet.add(parts[1]);
            } else if (name === 'Skill') {
              const sk = (block.input || {}).skill;
              if (sk) skillSet.add(sk.includes(':') ? sk.split(':')[0] : sk);
            }
          }
        }
      }
    } catch {}
  }

  const result = {
    projectPath,
    tool,
    msgCount,
    userMsgCount,
    totalUserMsgs,
    firstMsg,
    customTitle,
    firstTs,
    lastTs,
    fileSize: stat.size,
    worktreeOriginalCwd,
    lastRecap,
    mcpServers: Array.from(mcpSet),
    skills: Array.from(skillSet),
  };

  // Cache to disk
  _parsedDiskCache[cacheKey] = result;
  _parsedDiskCacheDirty = true;
  return result;
}

function mergeClaudeSessionDetail(session, summary, sessionFile) {
  if (!session || !summary) return;

  session.tool = summary.tool || session.tool;
  session.has_detail = true;
  session.file_size = summary.fileSize;
  session.detail_messages = summary.msgCount;
  session.user_messages = summary.userMsgCount || 0;
  session.total_interactions = summary.totalUserMsgs || summary.userMsgCount || 0;
  session._session_file = sessionFile;
  session.mcp_servers = summary.mcpServers || [];
  session.skills = summary.skills || [];

  if (!session.project && summary.projectPath) {
    session.project = summary.projectPath;
    session.project_short = summary.projectPath.replace(os.homedir(), '~');
  }

  if (summary.worktreeOriginalCwd) {
    session.worktree_original_cwd = summary.worktreeOriginalCwd;
  }

  if (summary.customTitle) {
    session.session_name = summary.customTitle;
  }

  if (summary.lastRecap) {
    session.recap = summary.lastRecap;
  }
}

function parseCodexSessionIndex(codexDir) {
  const titles = {};
  const titleMeta = {};
  const indexFile = path.join(codexDir, 'session_index.jsonl');
  if (!fs.existsSync(indexFile)) return titles;

  const parseUpdatedAt = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return NaN;
      if (/^\d+$/.test(trimmed)) return Number(trimmed);
      return Date.parse(trimmed);
    }
    return NaN;
  };

  let lines;
  try {
    lines = readLines(indexFile);
  } catch {
    return titles;
  }

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const sid = entry.id || entry.session_id || entry.sessionId;
      if (!sid || typeof entry.thread_name !== 'string') continue;
      const title = entry.thread_name.trim();
      if (!title) continue;

      const updatedAt = parseUpdatedAt(entry.updated_at);
      const hasUpdatedAt = Number.isFinite(updatedAt);
      const existing = titleMeta[sid];

      if (!existing) {
        titles[sid] = title.slice(0, 200);
        titleMeta[sid] = { updatedAt, hasUpdatedAt };
        continue;
      }

      if (
        (hasUpdatedAt && !existing.hasUpdatedAt) ||
        (hasUpdatedAt && existing.hasUpdatedAt && updatedAt >= existing.updatedAt) ||
        (!hasUpdatedAt && !existing.hasUpdatedAt)
      ) {
        titles[sid] = title.slice(0, 200);
        titleMeta[sid] = { updatedAt, hasUpdatedAt };
      }
    } catch {}
  }

  return titles;
}

// Codex Desktop (>= 0.133.0-alpha.1) ingests Claude Code sessions from
// ~/.claude/projects/**/*.jsonl, rewrites them as Codex rollouts under
// ~/.codex/sessions/YYYY/MM/DD/, and registers them in session_index.jsonl.
// The imported rollout gets a fresh UUIDv7 (originator: "Codex Desktop",
// turn_id: "external-import-turn-1"), while the original Claude file with its
// own UUIDv4 session id stays in place. Codbash loads both — the user sees the
// same conversation twice, once as a Claude session and once as a fake Codex
// session.
//
// The ledger ~/.codex/external_agent_session_imports.json maps each import's
// new thread id back to the source Claude path. We use it to skip imports
// whose original file still exists on disk. If the source has been deleted,
// we keep the Codex copy so no history is lost.
function parseCodexExternalImports(codexDir) {
  const importedThreadIds = new Set();
  const ledgerFile = path.join(codexDir, 'external_agent_session_imports.json');
  if (!fs.existsSync(ledgerFile)) return importedThreadIds;
  let raw;
  try {
    raw = fs.readFileSync(ledgerFile, 'utf8');
  } catch {
    return importedThreadIds;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return importedThreadIds;
  }
  const records = Array.isArray(data && data.records) ? data.records : [];
  for (const rec of records) {
    if (!rec || typeof rec.imported_thread_id !== 'string') continue;
    const src = typeof rec.source_path === 'string' ? rec.source_path : '';
    // Only skip the Codex copy when the original is still on disk — otherwise
    // the imported rollout is the only surviving copy of the conversation.
    if (src && fs.existsSync(src)) {
      importedThreadIds.add(rec.imported_thread_id);
    }
  }
  return importedThreadIds;
}

function scanOpenCodeSessions() {
  const sessions = [];
  if (!fs.existsSync(OPENCODE_DB)) return sessions;

  try {
    // Use sqlite3 CLI with tab separator — session titles can contain pipes
    // (e.g. "review changes [commit|branch|pr]") which break the default | separator
    const rows = execFileSync('sqlite3', [
      '-separator', '\t',
      OPENCODE_DB,
      'SELECT s.id, s.title, s.directory, s.time_created, s.time_updated, COUNT(m.id) as msg_count FROM session s LEFT JOIN message m ON m.session_id = s.id GROUP BY s.id ORDER BY s.time_updated DESC'
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();

    if (!rows) return sessions;

    // Get MCP/Skills usage per session in one query
    const sessionMcp = {};
    const sessionSkills = {};
    try {
      const toolRows = execFileSync('sqlite3', [
        '-separator', '\t',
        OPENCODE_DB,
        "SELECT session_id, json_extract(data, '$.tool'), json_extract(data, '$.state.input.name') FROM part WHERE json_extract(data, '$.type') = 'tool'"
      ], { encoding: 'utf8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, windowsHide: true }).trim();
      if (toolRows) {
        for (const tr of toolRows.split('\n')) {
          const cols = tr.split('\t');
          if (cols.length < 2) continue;
          const sid = cols[0];
          const toolName = cols[1];
          const skillName = cols[2];
          if (!sid || !toolName) continue;
          // Skill tool: collect skill name
          if (toolName === 'skill' || toolName === 'skill_mcp') {
            if (skillName) {
              if (!sessionSkills[sid]) sessionSkills[sid] = new Set();
              // Plugin prefix: "superpowers:writing-plans" -> "superpowers"
              // For OpenCode keep full name (e.g. "openspec-propose", "chrome-devtools")
              const sk = skillName.includes(':') ? skillName.split(':')[0] : skillName;
              sessionSkills[sid].add(sk);
            }
            continue;
          }
          // MCP tool: extract server name
          const server = parseOpenCodeMcpServer(toolName);
          if (server) {
            if (!sessionMcp[sid]) sessionMcp[sid] = new Set();
            sessionMcp[sid].add(server);
          }
        }
      }
    } catch {}

    for (const row of rows.split('\n')) {
      const parts = row.split('\t');
      if (parts.length < 6) continue;
      const [id, title, directory, timeCreated, timeUpdated, msgCount] = parts;

      sessions.push({
        id: id,
        tool: 'opencode',
        project: directory || '',
        project_short: (directory || '').replace(os.homedir(), '~'),
        session_name: title || '',
        first_ts: parseInt(timeCreated) || Date.now(),
        last_ts: parseInt(timeUpdated) || Date.now(),
        messages: parseInt(msgCount) || 0,
        first_message: '',
        has_detail: true,
        file_size: 0,
        detail_messages: parseInt(msgCount) || 0,
        mcp_servers: sessionMcp[id] ? Array.from(sessionMcp[id]) : [],
        skills: sessionSkills[id] ? Array.from(sessionSkills[id]) : [],
      });
    }
  } catch {}

  return sessions;
}

function loadOpenCodeDetail(sessionId) {
  if (!fs.existsSync(OPENCODE_DB)) return { messages: [] };

  try {
    // Get messages with parts joined
    const rows = execFileSync('sqlite3', [
      OPENCODE_DB,
      `SELECT m.id, m.data, GROUP_CONCAT(p.data, '|||') FROM message m LEFT JOIN part p ON p.message_id = m.id WHERE m.session_id = '${sessionId.replace(/'/g, "''")}' GROUP BY m.id ORDER BY m.time_created`
    ], { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();

    if (!rows) return { messages: [] };

    const messages = [];
    for (const row of rows.split('\n')) {
      const sepIdx = row.indexOf('|');
      if (sepIdx < 0) continue;

      let rest = row.slice(sepIdx + 1);
      const msgId = row.slice(0, sepIdx);

      let msgJson, partsRaw;
      try {
        let braceCount = 0;
        let jsonEnd = 0;
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === '{') braceCount++;
          if (rest[i] === '}') { braceCount--; if (braceCount === 0) { jsonEnd = i + 1; break; } }
        }
        msgJson = rest.slice(0, jsonEnd);
        partsRaw = rest.slice(jsonEnd + 1);
      } catch { continue; }

      let msgData;
      try { msgData = JSON.parse(msgJson); } catch { continue; }

      const role = msgData.role;
      if (role !== 'user' && role !== 'assistant') continue;

      // Extract text + tools from parts
      let content = '';
      const tools = [];
      const toolSeen = new Set();
      if (partsRaw) {
        for (const partStr of partsRaw.split('|||')) {
          try {
            const part = JSON.parse(partStr);
            if (part.type === 'text' && part.text) {
              content += part.text + '\n';
            } else if (part.type === 'tool' && part.tool) {
              const toolName = part.tool;
              if (toolName === 'skill' || toolName === 'skill_mcp') {
                const skillRaw = part.state && part.state.input && part.state.input.name;
                if (skillRaw) {
                  const sk = skillRaw.includes(':') ? skillRaw.split(':')[0] : skillRaw;
                  const key = 'skill:' + sk;
                  if (!toolSeen.has(key)) {
                    toolSeen.add(key);
                    tools.push({ type: 'skill', skill: sk });
                  }
                }
              } else {
                const server = parseOpenCodeMcpServer(toolName);
                if (server) {
                  const tool = toolName.slice(server.length + 1);
                  const key = 'mcp:' + server + ':' + tool;
                  if (!toolSeen.has(key)) {
                    toolSeen.add(key);
                    tools.push({ type: 'mcp', server: server, tool: tool });
                  }
                }
              }
            }
          } catch {}
        }
      }

      content = content.trim();
      if (!content) continue;

      const tokens = msgData.tokens || {};

      const msg = {
        role: role,
        content: content.slice(0, 2000),
        uuid: '',
        model: msgData.modelID || msgData.model?.modelID || '',
        tokens: tokens,
        _dbId: msgId,
      };
      if (tools.length > 0) msg.tools = tools;
      messages.push(msg);
    }

    return { messages: messages.slice(0, 200) };
  } catch {
    return { messages: [] };
  }
}

function scanKiloCliSessions() {
  const sessions = [];
  if (!fs.existsSync(KILO_DB)) return sessions;

  try {
    const rows = execFileSync('sqlite3', [
      '-separator', '\t',
      KILO_DB,
      'SELECT s.id, s.title, s.directory, s.time_created, s.time_updated, COUNT(m.id) as msg_count FROM session s LEFT JOIN message m ON m.session_id = s.id GROUP BY s.id ORDER BY s.time_updated DESC'
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();

    if (!rows) return sessions;

    const sessionMcp = {};
    const sessionSkills = {};
    try {
      const toolRows = execFileSync('sqlite3', [
        '-separator', '\t',
        KILO_DB,
        "SELECT session_id, json_extract(data, '$.tool'), json_extract(data, '$.state.input.name') FROM part WHERE json_extract(data, '$.type') = 'tool'"
      ], { encoding: 'utf8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, windowsHide: true }).trim();
      if (toolRows) {
        for (const tr of toolRows.split('\n')) {
          const cols = tr.split('\t');
          if (cols.length < 2) continue;
          const sid = cols[0];
          const toolName = cols[1];
          const skillName = cols[2];
          if (!sid || !toolName) continue;
          if (toolName === 'skill' || toolName === 'skill_mcp') {
            if (skillName) {
              if (!sessionSkills[sid]) sessionSkills[sid] = new Set();
              const sk = skillName.includes(':') ? skillName.split(':')[0] : skillName;
              sessionSkills[sid].add(sk);
            }
            continue;
          }
          const server = parseKiloMcpServer(toolName);
          if (server) {
            if (!sessionMcp[sid]) sessionMcp[sid] = new Set();
            sessionMcp[sid].add(server);
          }
        }
      }
    } catch {}

    for (const row of rows.split('\n')) {
      const parts = row.split('\t');
      if (parts.length < 6) continue;
      const [id, title, directory, timeCreated, timeUpdated, msgCount] = parts;

      sessions.push({
        id: id,
        tool: 'kilo',
        project: directory || '',
        project_short: (directory || '').replace(os.homedir(), '~'),
        first_ts: parseInt(timeCreated) || Date.now(),
        last_ts: parseInt(timeUpdated) || Date.now(),
        messages: parseInt(msgCount) || 0,
        first_message: title || '',
        has_detail: true,
        file_size: 0,
        detail_messages: parseInt(msgCount) || 0,
        mcp_servers: sessionMcp[id] ? Array.from(sessionMcp[id]) : [],
        skills: sessionSkills[id] ? Array.from(sessionSkills[id]) : [],
      });
    }
  } catch {}

  return sessions;
}

function loadKiloCliDetail(sessionId) {
  if (!fs.existsSync(KILO_DB)) return { messages: [] };

  try {
    const rows = execFileSync('sqlite3', [
      KILO_DB,
      `SELECT m.id, m.data, GROUP_CONCAT(p.data, '|||') FROM message m LEFT JOIN part p ON p.message_id = m.id WHERE m.session_id = '${sessionId.replace(/'/g, "''")}' GROUP BY m.id ORDER BY m.time_created`
    ], { encoding: 'utf8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, windowsHide: true }).trim();

    if (!rows) return { messages: [] };

    const messages = [];
    for (const row of rows.split('\n')) {
      const sepIdx = row.indexOf('|');
      if (sepIdx < 0) continue;

      let rest = row.slice(sepIdx + 1);
      const msgId = row.slice(0, sepIdx);
      let msgJson, partsRaw;
      try {
        let braceCount = 0;
        let jsonEnd = 0;
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === '{') braceCount++;
          if (rest[i] === '}') { braceCount--; if (braceCount === 0) { jsonEnd = i + 1; break; } }
        }
        msgJson = rest.slice(0, jsonEnd);
        partsRaw = rest.slice(jsonEnd + 1);
      } catch { continue; }

      let msgData;
      try { msgData = JSON.parse(msgJson); } catch { continue; }

      const role = msgData.role;
      if (role !== 'user' && role !== 'assistant') continue;

      let content = '';
      const tools = [];
      const toolSeen = new Set();
      if (partsRaw) {
        for (const partStr of partsRaw.split('|||')) {
          try {
            const part = JSON.parse(partStr);
            if (part.type === 'text' && part.text) {
              content += part.text + '\n';
            } else if (part.type === 'tool' && part.tool) {
              const toolName = part.tool;
              if (toolName === 'skill' || toolName === 'skill_mcp') {
                const skillRaw = part.state && part.state.input && part.state.input.name;
                if (skillRaw) {
                  const sk = skillRaw.includes(':') ? skillRaw.split(':')[0] : skillRaw;
                  const key = 'skill:' + sk;
                  if (!toolSeen.has(key)) {
                    toolSeen.add(key);
                    tools.push({ type: 'skill', skill: sk });
                  }
                }
              } else {
                const server = parseKiloMcpServer(toolName);
                if (server) {
                  const tool = toolName.slice(server.length + 1);
                  const key = 'mcp:' + server + ':' + tool;
                  if (!toolSeen.has(key)) {
                    toolSeen.add(key);
                    tools.push({ type: 'mcp', server: server, tool: tool });
                  }
                }
              }
            }
          } catch {}
        }
      }

      content = content.trim();
      if (!content) continue;

      const tokens = msgData.tokens || {};

      const msg = {
        role: role,
        content: content.slice(0, 2000),
        uuid: '',
        model: msgData.modelID || msgData.model?.modelID || '',
        tokens: tokens,
        _dbId: msgId,
      };
      if (tools.length > 0) msg.tools = tools;
      messages.push(msg);
    }

    return { messages: messages.slice(0, 200) };
  } catch {
    return { messages: [] };
  }
}

function parseWorkspaceYaml(text) {
  const result = {};
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^(\w+):\s*(.*)$/);
    if (m) {
      const key = m[1];
      const val = m[2].trim();
      if (val === '|-' || val === '|') {
        const parts = [];
        i++;
        while (i < lines.length && /^\s+/.test(lines[i])) {
          parts.push(lines[i].trim());
          i++;
        }
        result[key] = parts.join(' ').trim();
        continue;
      }
      result[key] = val;
    }
    i++;
  }
  return result;
}

function scanCopilotCliSessions() {
  const sessions = [];
  const homedir = ALL_HOMES[0];

  // VS Code / CLI sessions
  let uuids = [];
  try { uuids = fs.readdirSync(COPILOT_SESSION_DIR); } catch {}
  for (const uuid of uuids) {
    if (uuid.length !== 36) continue;
    const dir = path.join(COPILOT_SESSION_DIR, uuid);
    try {
      const yamlPath = path.join(dir, 'workspace.yaml');
      const eventsPath = path.join(dir, 'events.jsonl');
      if (!fs.existsSync(yamlPath) || !fs.existsSync(eventsPath)) continue;

      const yaml = parseWorkspaceYaml(fs.readFileSync(yamlPath, 'utf8'));
      const cwd = yaml.cwd || '';
      let summary = yaml.summary || '';
      if (summary === 'exit' || summary === '') summary = '';

      let userMsgCount = 0;
      let firstUserMsg = '';
      const eventsText = fs.readFileSync(eventsPath, 'utf8');
      for (const line of eventsText.split('\n')) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'user.message' && ev.data && ev.data.content) {
            userMsgCount++;
            if (!firstUserMsg) firstUserMsg = ev.data.content;
          }
        } catch {}
      }

      let isActive = false;
      try {
        const files = fs.readdirSync(dir);
        for (const f of files) {
          const lm = f.match(/^inuse\.(\d+)\.lock$/);
          if (lm) {
            try { process.kill(parseInt(lm[1], 10), 0); isActive = true; } catch {}
          }
        }
      } catch {}

      const stat = fs.statSync(eventsPath);
      sessions.push({
        id: uuid,
        tool: 'copilot',
        project: cwd,
        project_short: cwd.replace(homedir, '~'),
        first_ts: yaml.created_at ? Date.parse(yaml.created_at) : stat.ctimeMs,
        last_ts: yaml.updated_at ? Date.parse(yaml.updated_at) : stat.mtimeMs,
        messages: userMsgCount,
        first_message: summary || firstUserMsg || '',
        has_detail: true,
        file_size: stat.size,
        detail_messages: eventsText.split('\n').filter(l => l.trim()).length,
        mcp_servers: [],
        skills: [],
        active: isActive,
      });
    } catch {}
  }

  // JetBrains sessions
  let jbUuids = [];
  try { jbUuids = fs.readdirSync(COPILOT_JB_DIR); } catch {}
  for (const uuid of jbUuids) {
    if (uuid.length !== 36) continue;
    const partitionPath = path.join(COPILOT_JB_DIR, uuid, 'partition-1.jsonl');
    try {
      if (!fs.existsSync(partitionPath)) continue;
      const eventsText = fs.readFileSync(partitionPath, 'utf8');
      let conversationId = uuid;
      let cwd = '';
      let userMsgCount = 0;
      let firstUserMsg = '';
      let firstTs = 0;
      let lastTs = 0;

      for (const line of eventsText.split('\n')) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'partition.created' && ev.data && ev.data.conversationId) {
            conversationId = ev.data.conversationId;
          }
          if (ev.type === 'session.start' && ev.data && ev.data.context) {
            cwd = ev.data.context.cwd || '';
            if (ev.timestamp) firstTs = Date.parse(ev.timestamp);
          }
          if (ev.type === 'user.message' && ev.data && ev.data.content) {
            userMsgCount++;
            if (!firstUserMsg) firstUserMsg = ev.data.content;
            if (ev.timestamp) lastTs = Date.parse(ev.timestamp);
          }
        } catch {}
      }

      const stat = fs.statSync(partitionPath);
      sessions.push({
        id: conversationId,
        tool: 'copilot',
        project: cwd,
        project_short: cwd.replace(ALL_HOMES[0], '~'),
        first_ts: firstTs || stat.ctimeMs,
        last_ts: lastTs || stat.mtimeMs,
        messages: userMsgCount,
        first_message: firstUserMsg || '',
        has_detail: true,
        file_size: stat.size,
        detail_messages: eventsText.split('\n').filter(l => l.trim()).length,
        mcp_servers: [],
        skills: [],
        active: false,
        _jbPath: partitionPath,
      });
    } catch {}
  }

  return sessions;
}

function loadCopilotCliDetail(sessionId) {
  // Validate UUID to prevent path traversal
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    return { messages: [] };
  }
  // Try VS Code session dir first
  let eventsPath = path.join(COPILOT_SESSION_DIR, sessionId, 'events.jsonl');
  if (!fs.existsSync(eventsPath)) {
    // Try JetBrains: scan for matching conversationId
    try {
      const jbUuids = fs.readdirSync(COPILOT_JB_DIR);
      for (const uuid of jbUuids) {
        const p = path.join(COPILOT_JB_DIR, uuid, 'partition-1.jsonl');
        if (fs.existsSync(p)) {
          const text = fs.readFileSync(p, 'utf8');
          for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            try {
              const ev = JSON.parse(line);
              if (ev.type === 'partition.created' && ev.data && ev.data.conversationId === sessionId) {
                eventsPath = p;
                break;
              }
            } catch {}
          }
        }
        if (eventsPath !== path.join(COPILOT_SESSION_DIR, sessionId, 'events.jsonl')) break;
      }
    } catch {}
  }
  if (!fs.existsSync(eventsPath)) return { messages: [] };

  const messages = [];
  let currentModel = '';
  let assistantBuffer = '';
  let assistantTurnId = null;
  let assistantTurnStart = null;

  const lines = fs.readFileSync(eventsPath, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }

    if (ev.type === 'session.model_change' && ev.data) {
      currentModel = ev.data.newModel || currentModel;
    }
    if (ev.type === 'assistant.turn_start') {
      assistantBuffer = '';
      assistantTurnId = (ev.id) || (ev.data && ev.data.turnId) || null;
      assistantTurnStart = ev.timestamp || null;
    }
    if (ev.type === 'assistant.message' && ev.data) {
      const content = ev.data.content || '';
      if (content) assistantBuffer += content;
    }
    if (ev.type === 'assistant.turn_end') {
      if (assistantBuffer.trim()) {
        messages.push({
          role: 'assistant',
          content: assistantBuffer.trim(),
          uuid: assistantTurnId,
          timestamp: assistantTurnStart,
          model: currentModel || undefined,
        });
      }
      assistantBuffer = '';
      assistantTurnId = null;
    }
    if (ev.type === 'user.message' && ev.data) {
      const content = ev.data.content || ev.data.transformedContent || '';
      if (content.trim()) {
        messages.push({
          role: 'user',
          content: content.trim(),
          uuid: ev.id || null,
          timestamp: ev.timestamp || null,
        });
      }
    }
  }

  // Flush incomplete assistant turn (stream cut before turn_end)
  if (assistantBuffer.trim()) {
    messages.push({
      role: 'assistant',
      content: assistantBuffer.trim(),
      uuid: assistantTurnId,
      timestamp: assistantTurnStart,
      model: currentModel || undefined,
    });
  }

  return { messages: messages.slice(0, 200) };
}

function scanKiroSessions() {
  const sessions = [];
  if (!fs.existsSync(KIRO_DB)) return sessions;

  try {
    const rows = execFileSync('sqlite3', [
      '-separator', '\t',
      KIRO_DB,
      'SELECT key, conversation_id, created_at, updated_at, substr(value, 1, 500), length(value) FROM conversations_v2 ORDER BY updated_at DESC'
    ], { encoding: 'utf8', timeout: 5000, maxBuffer: 50 * 1024 * 1024, windowsHide: true }).trim();

    if (!rows) return sessions;

    for (const row of rows.split('\n')) {
      const parts = row.split('\t');
      if (parts.length < 5) continue;
      const [directory, convId, createdAt, updatedAt, valuePeek, valueLen] = parts;

      // Extract first user prompt and estimate message count from JSON peek
      let firstMsg = '';
      let msgCount = 0;
      try {
        const promptMatch = valuePeek.match(/"prompt":"([^"]{1,100})"/);
        if (promptMatch) firstMsg = promptMatch[1];
        // Count "prompt" occurrences as rough message estimate (each turn has user+assistant)
        const promptCount = (valuePeek.match(/"prompt"/g) || []).length;
        msgCount = promptCount * 2; // user + assistant per turn
        if (msgCount === 0 && parseInt(valueLen) > 100) msgCount = Math.max(2, Math.floor(parseInt(valueLen) / 2000));
      } catch {}

      sessions.push({
        id: convId,
        tool: 'kiro',
        project: directory || '',
        project_short: (directory || '').replace(os.homedir(), '~'),
        first_ts: parseInt(createdAt) || Date.now(),
        last_ts: parseInt(updatedAt) || Date.now(),
        messages: msgCount,
        first_message: firstMsg,
        has_detail: true,
        file_size: parseInt(valueLen) || 0,
        detail_messages: msgCount,
      });
    }
  } catch {}

  return sessions;
}

function loadKiroDetail(conversationId) {
  if (!fs.existsSync(KIRO_DB)) return { messages: [] };

  try {
    const raw = execFileSync('sqlite3', [
      KIRO_DB,
      `SELECT value FROM conversations_v2 WHERE conversation_id = '${conversationId.replace(/'/g, "''")}';`
    ], { encoding: 'utf8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, windowsHide: true }).trim();

    if (!raw) return { messages: [] };

    const data = JSON.parse(raw);
    const messages = [];

    for (const entry of (data.history || [])) {
      if (entry.user) {
        const prompt = (entry.user.content || {}).Prompt || {};
        const text = prompt.prompt || '';
        if (text) messages.push({ role: 'user', content: text.slice(0, 2000), uuid: '' });
      }
      if (entry.assistant) {
        // assistant can be { Response: {...} } or { ToolUse: {...} } — both carry
        // content + message_id. Kiro started emitting ToolUse turns, which were
        // dropped when only Response was read.
        const resp = entry.assistant.Response || entry.assistant.ToolUse || entry.assistant.response || {};
        const text = resp.content || '';
        if (text) messages.push({ role: 'assistant', content: text.slice(0, 2000), uuid: resp.message_id || '' });
      }
    }

    return { messages: messages.slice(0, 200) };
  } catch {
    return { messages: [] };
  }
}

// ── Kiro CLI (new format: ~/.kiro/sessions/cli/, since ~May 2026) ─────────────

function scanKiroCliSessions() {
  const sessions = [];
  if (!fs.existsSync(KIRO_SESSIONS_DIR)) return sessions;

  let files;
  try { files = fs.readdirSync(KIRO_SESSIONS_DIR, { withFileTypes: true }); } catch { return sessions; }

  for (const entry of files) {
    const f = entry.name;
    // Reject symlinks so a crafted <uuid>.json link can't leak an out-of-tree
    // file through the dashboard (matches the Claude reader's symlink guard).
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!f.endsWith('.json')) continue;
    const sessionId = f.slice(0, -5);
    // skip if not a strict UUID name
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) continue;

    try {
      const meta = JSON.parse(fs.readFileSync(path.join(KIRO_SESSIONS_DIR, f), 'utf8'));
      const createdMs = meta.created_at ? new Date(meta.created_at).getTime() : 0;
      const updatedMs = meta.updated_at ? new Date(meta.updated_at).getTime() : 0;
      const jsonlPath = path.join(KIRO_SESSIONS_DIR, sessionId + '.jsonl');
      // Only trust a regular (non-symlink) events file; a symlinked .jsonl
      // would otherwise be followed by loadKiroCliDetail's readFileSync.
      let jsonlStat = null;
      try { jsonlStat = fs.lstatSync(jsonlPath); } catch {}
      const hasDetail = !!(jsonlStat && jsonlStat.isFile());
      const fileSize = hasDetail ? jsonlStat.size : 0;

      sessions.push({
        id: sessionId,
        tool: 'kiro',
        format: 'kiro-cli',
        project: meta.cwd || '',
        project_short: (meta.cwd || '').replace(os.homedir(), '~'),
        first_ts: createdMs || Date.now(),
        last_ts: updatedMs || Date.now(),
        messages: fileSize > 0 ? Math.max(2, Math.floor(fileSize / 3000)) : 0,
        first_message: meta.title || '',
        has_detail: hasDetail,
        file_size: fileSize,
        detail_messages: 0,
      });
    } catch {}
  }

  return sessions;
}

function loadKiroCliDetail(sessionId) {
  // sessionId is untrusted here (resolved from a request param) — require a
  // strict UUID before building the path to close a path-traversal vector.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    return { messages: [] };
  }
  const jsonlPath = path.join(KIRO_SESSIONS_DIR, sessionId + '.jsonl');
  // Reject symlinks (and non-regular files) before reading so a crafted link
  // named <uuid>.jsonl can't leak an out-of-tree file through the dashboard.
  let jsonlStat;
  try { jsonlStat = fs.lstatSync(jsonlPath); } catch { return { messages: [] }; }
  if (!jsonlStat.isFile()) return { messages: [] };

  const messages = [];
  try {
    const lines = fs.readFileSync(jsonlPath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }

      const { kind, data } = entry;
      if (!data) continue;

      if (kind === 'Prompt') {
        // data.content is array of {kind, data} blocks
        const text = (data.content || [])
          .filter(b => b.kind === 'text')
          .map(b => b.data || '')
          .join('').trim();
        if (text) messages.push({ role: 'user', content: text.slice(0, 2000), uuid: data.message_id || '' });

      } else if (kind === 'AssistantMessage') {
        const text = (data.content || [])
          .filter(b => b.kind === 'text')
          .map(b => b.data || '')
          .join('').trim();
        if (text) messages.push({ role: 'assistant', content: text.slice(0, 2000), uuid: data.message_id || '' });
      }
    }
  } catch {}

  return { messages: messages.slice(0, 200) };
}

// ── Copilot Chat (VS Code extension) ─────────────────────────

// Build workspace-hash -> project path mapping for VS Code workspaceStorage
let _copilotWsMapCache = null;
const COPILOT_WS_MAP_CACHE_FILE = path.join(os.tmpdir(), 'codbash-copilot-ws-map.json');
const COPILOT_WS_MAP_TTL = 600000; // 10 minutes

function buildCopilotWorkspaceMap() {
  if (_copilotWsMapCache) return _copilotWsMapCache;

  // Current mtime of VS Code workspaceStorage — cache is invalidated if it changed
  let currentWsMtime = 0;
  try {
    if (fs.existsSync(VSCODE_WORKSPACE_STORAGE)) {
      currentWsMtime = fs.statSync(VSCODE_WORKSPACE_STORAGE).mtimeMs;
    }
  } catch {}

  // Try disk cache first — valid only if TTL not expired AND workspaceStorage mtime unchanged
  try {
    if (fs.existsSync(COPILOT_WS_MAP_CACHE_FILE)) {
      const cached = JSON.parse(fs.readFileSync(COPILOT_WS_MAP_CACHE_FILE, 'utf8'));
      const fresh = cached._ts && (Date.now() - cached._ts) < COPILOT_WS_MAP_TTL;
      const mtimeMatches = cached._wsMtime === currentWsMtime;
      if (fresh && mtimeMatches) {
        delete cached._ts;
        delete cached._wsMtime;
        _copilotWsMapCache = cached;
        return cached;
      }
    }
  } catch {}

  const map = {}; // hash -> { folder, chatDir }
  if (!fs.existsSync(VSCODE_WORKSPACE_STORAGE)) return map;

  try {
    for (const hash of fs.readdirSync(VSCODE_WORKSPACE_STORAGE)) {
      const chatDir = path.join(VSCODE_WORKSPACE_STORAGE, hash, 'chatSessions');
      if (!fs.existsSync(chatDir)) continue;

      // Read workspace.json for project path
      let folder = '';
      try {
        const wsJson = path.join(VSCODE_WORKSPACE_STORAGE, hash, 'workspace.json');
        const wsData = JSON.parse(fs.readFileSync(wsJson, 'utf8'));
        folder = wsData.folder || '';
        if (folder.startsWith('file://')) {
          folder = decodeURIComponent(folder.replace('file://', ''));
          // Windows: /D:/path -> D:/path
          if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(folder)) {
            folder = folder.slice(1);
          }
        } else if (folder.startsWith('vscode-remote://')) {
          const m = folder.match(/vscode-remote:\/\/[^/]+(\/.*)/);
          folder = m ? decodeURIComponent(m[1]) : '';
        }
      } catch {}

      map[hash] = { folder, chatDir };
    }
  } catch {}

  _copilotWsMapCache = map;

  try {
    const toSave = {};
    for (const k of Object.keys(map)) toSave[k] = map[k];
    toSave._ts = Date.now();
    toSave._wsMtime = currentWsMtime;
    fs.writeFileSync(COPILOT_WS_MAP_CACHE_FILE, JSON.stringify(toSave));
  } catch {}

  return map;
}

// Extract text from a Copilot response array (mix of text, thinking, tool invocations)
function extractCopilotResponseText(response) {
  if (!Array.isArray(response)) return '';
  const parts = [];
  for (const item of response) {
    // Text responses: kind is absent, 'text', or 'markdownContent'
    if ((!item.kind || item.kind === 'text' || item.kind === 'markdownContent') && typeof item.value === 'string') {
      parts.push(item.value);
    }
  }
  return parts.join('').trim();
}

// Parse a Copilot JSON session file — returns { requests, creationDate, sessionId }
// Note: large files (30+ MB) are slow because of embedded image attachments in variableData.
// JSON.parse is unavoidable here, but Node handles it in ~1-2s for typical files.
function parseCopilotJson(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

// Disk cache for Copilot session metadata (avoids re-scanning large files)
const COPILOT_PARSED_CACHE_FILE = path.join(os.tmpdir(), 'codbash-copilot-parsed-cache.json');
let _copilotParsedCache = null;

function _loadCopilotParsedCache() {
  if (_copilotParsedCache) return;
  try {
    if (fs.existsSync(COPILOT_PARSED_CACHE_FILE)) {
      _copilotParsedCache = JSON.parse(fs.readFileSync(COPILOT_PARSED_CACHE_FILE, 'utf8'));
    } else {
      _copilotParsedCache = {};
    }
  } catch { _copilotParsedCache = {}; }
}

function _saveCopilotParsedCache() {
  try { fs.writeFileSync(COPILOT_PARSED_CACHE_FILE, JSON.stringify(_copilotParsedCache)); } catch {}
}

// Scan metadata for a Copilot JSON file. Uses disk cache keyed by path|mtime|size.
function scanCopilotJsonMetadata(filePath, stat) {
  _loadCopilotParsedCache();
  const cacheKey = filePath + '|' + stat.mtimeMs + '|' + stat.size;
  if (_copilotParsedCache[cacheKey]) return _copilotParsedCache[cacheKey];

  let result;
  if (stat.size < 1048576) {
    // Small file (<1MB): full parse is fast
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const reqs = data.requests || [];
    result = {
      creationDate: data.creationDate || 0,
      msgCount: reqs.length,
      firstMsg: (reqs[0] && reqs[0].message && reqs[0].message.text || '').slice(0, 200),
    };
  } else {
    // Large file: peek first 4KB for metadata, estimate msg count
    const fd = fs.openSync(filePath, 'r');
    const peekBuf = Buffer.alloc(Math.min(4096, stat.size));
    fs.readSync(fd, peekBuf, 0, peekBuf.length, 0);
    fs.closeSync(fd);
    const peek = peekBuf.toString('utf8');
    let creationDate = 0;
    const cdMatch = peek.match(/"creationDate"\s*:\s*(\d+)/);
    if (cdMatch) creationDate = parseInt(cdMatch[1]);
    let firstMsg = '';
    const fmMatch = peek.match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (fmMatch) try { firstMsg = JSON.parse('"' + fmMatch[1] + '"').slice(0, 200); } catch {}
    // For large files, estimate message count (actual count loaded on detail view)
    // Average Copilot request is ~200KB-2MB with attachments
    result = { creationDate, msgCount: Math.max(1, Math.round(stat.size / 500000)), firstMsg };
  }

  _copilotParsedCache[cacheKey] = result;
  return result;
}

// Scan metadata for a Copilot JSONL file. Uses disk cache.
function scanCopilotJsonlMetadata(filePath, stat) {
  _loadCopilotParsedCache();
  const cacheKey = filePath + '|' + stat.mtimeMs + '|' + stat.size;
  if (_copilotParsedCache[cacheKey]) return _copilotParsedCache[cacheKey];

  let creationDate = 0, msgCount = 0, firstMsg = '';
  const lines = readLines(filePath);
  for (const line of lines) {
    if (line.startsWith('{"kind":0')) {
      const cdMatch = line.match(/"creationDate"\s*:\s*(\d+)/);
      if (cdMatch) creationDate = parseInt(cdMatch[1]);
      continue;
    }
    if (!_isCopilotLineRelevant(line)) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.kind === 2 && Array.isArray(entry.k) && entry.k.length === 1 && entry.k[0] === 'requests' && Array.isArray(entry.v)) {
      for (const req of entry.v) {
        msgCount++;
        if (!firstMsg && req.message && req.message.text) {
          firstMsg = req.message.text.slice(0, 200);
        }
      }
    }
  }

  const result = { creationDate, msgCount, firstMsg };
  _copilotParsedCache[cacheKey] = result;
  return result;
}

// Quick string check: does this JSONL line contain data we need?
// Skip kind:1 mutations (inputState, modelState, hasPendingEdits, responderUsername, etc.)
// and kind:2 splices to non-request paths — these often contain huge image byte arrays.
function _isCopilotLineRelevant(line) {
  // kind:0 (init) — always relevant
  if (line.startsWith('{"kind":0')) return true;
  // kind:2 with "requests" in path — relevant
  if (line.startsWith('{"kind":2') && line.includes('"requests"')) return true;
  // Everything else (kind:1, kind:2 without requests) — skip
  return false;
}

// Parse a Copilot JSONL mutation file — targeted extraction of requests & responses
// Performance: skips irrelevant lines (inputState, attachments with image byte arrays)
// BEFORE calling JSON.parse, avoiding parsing multi-MB attachment lines.
function parseCopilotJsonl(filePath) {
  const lines = readLines(filePath);
  let base = { requests: [] };
  const extraResponses = {}; // requestIndex -> [response items...]

  for (const line of lines) {
    if (!_isCopilotLineRelevant(line)) continue;

    let entry;
    try { entry = JSON.parse(line); } catch { continue; }

    if (entry.kind === 0) {
      // Initial state — extract only what we need, discard attachments
      const v = entry.v || {};
      base = { requests: v.requests || [], creationDate: v.creationDate, sessionId: v.sessionId };
    } else if (entry.kind === 2) {
      const k = entry.k || [];
      if (k.length === 1 && k[0] === 'requests' && Array.isArray(entry.v)) {
        // Splice new requests into requests array
        for (const req of entry.v) {
          base.requests.push(req);
        }
      } else if (k.length === 3 && k[0] === 'requests' && k[2] === 'response' && Array.isArray(entry.v)) {
        // Append response items to a specific request
        const idx = parseInt(k[1]);
        if (!isNaN(idx)) {
          if (!extraResponses[idx]) extraResponses[idx] = [];
          for (const item of entry.v) extraResponses[idx].push(item);
        }
      }
    }
  }

  // Merge extra responses into requests
  for (const idx of Object.keys(extraResponses)) {
    const i = parseInt(idx);
    if (base.requests[i]) {
      if (!base.requests[i].response) base.requests[i].response = [];
      for (const item of extraResponses[idx]) {
        base.requests[i].response.push(item);
      }
    }
  }

  return base;
}

function scanCopilotSessions() {
  const sessions = [];
  if (!fs.existsSync(VSCODE_WORKSPACE_STORAGE)) return sessions;

  const wsMap = buildCopilotWorkspaceMap();

  for (const hash of Object.keys(wsMap)) {
    const { folder, chatDir } = wsMap[hash];
    let files;
    try { files = fs.readdirSync(chatDir); } catch { continue; }

    for (const file of files) {
      if (!file.endsWith('.json') && !file.endsWith('.jsonl')) continue;
      const filePath = path.join(chatDir, file);
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }
      if (stat.size < 10) continue; // skip empty files

      let firstMsg = '';
      let msgCount = 0;
      let creationDate = 0;

      try {
        const meta = file.endsWith('.json')
          ? scanCopilotJsonMetadata(filePath, stat)
          : scanCopilotJsonlMetadata(filePath, stat);
        creationDate = meta.creationDate;
        msgCount = meta.msgCount;
        firstMsg = meta.firstMsg;
      } catch {}

      if (msgCount === 0) continue; // skip sessions with no user messages

      const sessionId = 'copilot-' + file.replace(/\.(json|jsonl)$/, '');
      sessions.push({
        id: sessionId,
        tool: 'copilot-chat',
        project: folder,
        project_short: folder.replace(os.homedir(), '~'),
        first_ts: creationDate || stat.birthtimeMs || stat.mtimeMs,
        last_ts: stat.mtimeMs,
        messages: msgCount * 2, // each request has user + assistant
        first_message: firstMsg,
        has_detail: true,
        file_size: stat.size,
        detail_messages: msgCount * 2,
        _file: filePath,
      });
    }
  }

  _saveCopilotParsedCache();
  return sessions;
}

function loadCopilotDetail(sessionId) {
  // Find file: check loaded sessions first, then scan
  const sessions = _sessionsCache || [];
  let filePath = null;
  for (const s of (Array.isArray(sessions) ? sessions : Object.values(sessions))) {
    if (s.id === sessionId && s._file) { filePath = s._file; break; }
  }

  if (!filePath) {
    // Fallback: search workspace storage
    const baseName = sessionId.replace(/^copilot-/, '');
    const wsMap = buildCopilotWorkspaceMap();
    for (const hash of Object.keys(wsMap)) {
      const { chatDir } = wsMap[hash];
      for (const ext of ['.json', '.jsonl']) {
        const candidate = path.join(chatDir, baseName + ext);
        if (fs.existsSync(candidate)) { filePath = candidate; break; }
      }
      if (filePath) break;
    }
  }

  if (!filePath || !fs.existsSync(filePath)) return { messages: [] };

  try {
    let data;
    if (filePath.endsWith('.jsonl')) {
      data = parseCopilotJsonl(filePath);
    } else {
      data = parseCopilotJson(filePath);
    }

    const messages = [];
    for (const req of (data.requests || [])) {
      // User message
      if (req.message && req.message.text) {
        messages.push({
          role: 'user',
          content: req.message.text.slice(0, 2000),
          uuid: req.requestId || '',
        });
      }

      // Assistant response: concatenate text parts from response array
      const respText = extractCopilotResponseText(req.response);
      if (respText) {
        messages.push({
          role: 'assistant',
          content: respText.slice(0, 2000),
          uuid: req.responseId || '',
        });
      }
    }

    return { messages: messages.slice(0, 200) };
  } catch {
    return { messages: [] };
  }
}

// Cursor stores each workspace under ~/.cursor/projects/<key>/ where <key> is the
// absolute path with / and . replaced by -. Hyphens inside a directory name are
// preserved, so splitting <key> on "-" cannot recover the path. Decode by
// greedily matching the longest real child directory name at each level.
function decodeCursorProjectFolderKey(proj) {
  if (!proj) return '';
  let enc = proj;
  let cwd = '';
  while (enc.length > 0) {
    const parent = cwd || '/';
    let dirs;
    try {
      dirs = fs.readdirSync(parent, { withFileTypes: true })
        .filter(function (e) { return e.isDirectory(); })
        .map(function (e) { return e.name; });
    } catch {
      return cwd || ('/' + proj.replace(/-/g, '/'));
    }
    dirs.sort(function (a, b) { return b.length - a.length; });
    var matched = null;
    for (var j = 0; j < dirs.length; j++) {
      var d = dirs[j];
      // Cursor encodes both / and . as -, so compare against encoded dir name
      var encoded = d.replace(/[^a-zA-Z0-9-]/g, '-');
      if (enc === encoded || (enc.startsWith(encoded) && (enc.length === encoded.length || enc[encoded.length] === '-'))) {
        matched = d;
        break;
      }
    }
    if (!matched) {
      var idx = enc.indexOf('-');
      var part = idx === -1 ? enc : enc.slice(0, idx);
      var next = cwd ? path.join(cwd, part) : path.join('/', part);
      if (fs.existsSync(next)) {
        cwd = next;
        enc = idx === -1 ? '' : enc.slice(idx + 1);
      } else {
        return cwd || ('/' + proj.replace(/-/g, '/'));
      }
      continue;
    }
    cwd = cwd ? path.join(cwd, matched) : path.join('/', matched);
    enc = enc.length === matched.length ? '' : enc.slice(matched.length + 1);
  }
  return cwd;
}

// Build composerId -> project path mapping from Cursor workspace storage
// Uses disk cache to avoid querying 190+ SQLite files on every startup
let _cursorWsMapCache = null;
const CURSOR_WS_MAP_CACHE_FILE = path.join(os.tmpdir(), 'codbash-cursor-ws-map.json');
const CURSOR_WS_MAP_TTL = 600000; // 10 minutes

function buildCursorWorkspaceMap() {
  if (_cursorWsMapCache) return _cursorWsMapCache;

  // Try loading from disk cache first (~1ms vs ~1500ms full rebuild)
  try {
    if (fs.existsSync(CURSOR_WS_MAP_CACHE_FILE)) {
      const cached = JSON.parse(fs.readFileSync(CURSOR_WS_MAP_CACHE_FILE, 'utf8'));
      if (cached._ts && (Date.now() - cached._ts) < CURSOR_WS_MAP_TTL) {
        delete cached._ts;
        _cursorWsMapCache = cached;
        return cached;
      }
    }
  } catch {}

  const map = {}; // composerId -> projectPath
  if (!fs.existsSync(CURSOR_WORKSPACE_STORAGE)) return map;

  try {
    // Step 1: Read all workspace.json files (fast fs reads, ~10ms)
    const hashToFolder = {};
    for (const hash of fs.readdirSync(CURSOR_WORKSPACE_STORAGE)) {
      const wsJson = path.join(CURSOR_WORKSPACE_STORAGE, hash, 'workspace.json');
      try {
        const wsData = JSON.parse(fs.readFileSync(wsJson, 'utf8'));
        let folder = wsData.folder || '';
        if (folder.startsWith('file://')) {
          folder = decodeURIComponent(folder.replace('file://', ''));
        } else if (folder.startsWith('vscode-remote://')) {
          const m = folder.match(/vscode-remote:\/\/[^/]+(\/.*)/);
          folder = m ? decodeURIComponent(m[1]) : '';
        }
        if (folder) hashToFolder[hash] = folder;
      } catch {}
    }

    // Step 2: Query workspace state.vscdb files for composer IDs
    for (const hash of Object.keys(hashToFolder)) {
      const wsDb = path.join(CURSOR_WORKSPACE_STORAGE, hash, 'state.vscdb');
      if (!fs.existsSync(wsDb)) continue;
      try {
        const raw = execFileSync('sqlite3', [
          wsDb,
          "SELECT value FROM ItemTable WHERE key = 'composer.composerData'"
        ], { encoding: 'utf8', timeout: 2000, windowsHide: true }).trim();
        if (!raw) continue;
        const data = JSON.parse(raw);
        for (const c of (data.allComposers || [])) {
          if (c.composerId) map[c.composerId] = hashToFolder[hash];
        }
      } catch {}
    }
  } catch {}

  _cursorWsMapCache = map;

  // Save to disk cache for fast startup next time
  try {
    fs.writeFileSync(CURSOR_WS_MAP_CACHE_FILE, JSON.stringify(Object.assign({ _ts: Date.now() }, map)));
  } catch {}

  return map;
}

function scanCursorSessions() {
  const sessions = [];
  const seenIds = new Set();

  // Scan ~/.cursor/projects/*/agent-transcripts/*/*.jsonl
  if (fs.existsSync(CURSOR_PROJECTS)) {
    try {
      for (const proj of fs.readdirSync(CURSOR_PROJECTS)) {
        const transcriptsDir = path.join(CURSOR_PROJECTS, proj, 'agent-transcripts');
        if (!fs.existsSync(transcriptsDir)) continue;

        const projectPath = decodeCursorProjectFolderKey(proj) || ('/' + proj.replace(/-/g, '/'));

        for (const sessDir of fs.readdirSync(transcriptsDir)) {
          const sessFile = path.join(transcriptsDir, sessDir, sessDir + '.jsonl');
          if (!fs.existsSync(sessFile)) continue;

          const stat = fs.statSync(sessFile);
          let firstMsg = '';
          let msgCount = 0;
          try {
            const firstLine = fs.readFileSync(sessFile, 'utf8').split('\n')[0].replace(/\r$/, '');
            const d = JSON.parse(firstLine);
            const content = (d.message || {}).content;
            if (Array.isArray(content)) {
              for (const part of content) {
                if (part.type === 'text' && part.text) {
                  // Strip <user_query> wrapper
                  firstMsg = part.text.replace(/<\/?user_query>/g, '').trim().slice(0, 200);
                  break;
                }
              }
            }
            // Count lines
            msgCount = readLines(sessFile).length;
          } catch {}

          seenIds.add(sessDir);
          sessions.push({
            id: sessDir,
            tool: 'cursor',
            project: projectPath,
            project_short: projectPath.replace(os.homedir(), '~'),
            first_ts: stat.mtimeMs - (msgCount * 60000), // rough estimate
            last_ts: stat.mtimeMs,
            messages: msgCount,
            first_message: firstMsg,
            has_detail: true,
            file_size: stat.size,
            detail_messages: msgCount,
            _file: sessFile,
          });
        }
      }
    } catch {}
  }

  // Also scan ~/.cursor/chats/*/ (Linux format)
  if (fs.existsSync(CURSOR_CHATS)) {
    try {
      for (const chatDir of fs.readdirSync(CURSOR_CHATS)) {
        const fullDir = path.join(CURSOR_CHATS, chatDir);
        if (!fs.statSync(fullDir).isDirectory()) continue;

        // Look for .jsonl or .json inside
        for (const f of fs.readdirSync(fullDir)) {
          if (!f.endsWith('.jsonl') && !f.endsWith('.json')) continue;
          const filePath = path.join(fullDir, f);
          const stat = fs.statSync(filePath);

          let firstMsg = '';
          let msgCount = 0;
          try {
            const firstLine = fs.readFileSync(filePath, 'utf8').split('\n')[0].replace(/\r$/, '');
            const d = JSON.parse(firstLine);
            if (d.role === 'user') {
              const content = (d.message || {}).content || d.content;
              if (typeof content === 'string') firstMsg = content.slice(0, 200);
              else if (Array.isArray(content)) {
                for (const p of content) {
                  if (p.text) { firstMsg = p.text.replace(/<\/?user_query>/g, '').trim().slice(0, 200); break; }
                }
              }
            }
            msgCount = readLines(filePath).length;
          } catch {}

          seenIds.add(chatDir);
          sessions.push({
            id: chatDir,
            tool: 'cursor',
            project: '',
            project_short: '',
            first_ts: stat.mtimeMs - (msgCount * 60000),
            last_ts: stat.mtimeMs,
            messages: msgCount,
            first_message: firstMsg,
            has_detail: true,
            file_size: stat.size,
            detail_messages: msgCount,
            _file: filePath,
          });
          break; // one file per chat dir
        }
      }
    } catch {}
  }

  // Cursor vscdb sessions are loaded via background task (see _loadCursorVscdbInBackground)
  // and merged into loadSessions() result when ready

  return sessions;
}

function loadCursorDetail(sessionId) {
  // Find the file
  let filePath = null;

  // Search in projects
  if (fs.existsSync(CURSOR_PROJECTS)) {
    for (const proj of fs.readdirSync(CURSOR_PROJECTS)) {
      const f = path.join(CURSOR_PROJECTS, proj, 'agent-transcripts', sessionId, sessionId + '.jsonl');
      if (fs.existsSync(f)) { filePath = f; break; }
    }
  }

  // Search in chats
  if (!filePath && fs.existsSync(CURSOR_CHATS)) {
    const chatDir = path.join(CURSOR_CHATS, sessionId);
    if (fs.existsSync(chatDir)) {
      for (const f of fs.readdirSync(chatDir)) {
        if (f.endsWith('.jsonl') || f.endsWith('.json')) {
          filePath = path.join(chatDir, f);
          break;
        }
      }
    }
  }

  // Try loading from global vscdb (Cursor stores most sessions here)
  if (!filePath && fs.existsSync(CURSOR_GLOBAL_DB)) {
    return loadCursorVscdbDetail(sessionId);
  }

  if (!filePath) return { messages: [] };

  const messages = [];
  const lines = readLines(filePath);

  for (const line of lines) {
    try {
      const d = JSON.parse(line);
      const role = d.role;
      if (role !== 'user' && role !== 'assistant') continue;

      const content = (d.message || {}).content || d.content || '';
      let text = '';
      if (typeof content === 'string') {
        text = content;
      } else if (Array.isArray(content)) {
        text = content
          .filter(function(p) { return p.type === 'text' && p.text; })
          .map(function(p) { return p.text; })
          .join('\n');
      }

      // Strip Cursor wrappers
      text = text.replace(/<\/?user_query>/g, '').replace(/<\/?tool_call>/g, '').trim();
      if (!text) continue;

      messages.push({ role: role, content: text.slice(0, 2000), uuid: '' });
    } catch {}
  }

  return { messages: messages.slice(0, 200) };
}

// Load Cursor session detail from global state.vscdb (composerData + bubbleId entries)
function loadCursorVscdbDetail(sessionId) {
  const messages = [];

  try {
    // Get bubble order from composerData
    const cleanId = sessionId.replace(/'/g, "''");
    const composerRaw = execFileSync('sqlite3', [
      CURSOR_GLOBAL_DB,
      "SELECT value FROM cursorDiskKV WHERE key = 'composerData:" + cleanId + "'"
    ], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();

    if (!composerRaw) return { messages: [] };

    const composer = JSON.parse(composerRaw);
    const bubbleHeaders = composer.fullConversationHeadersOnly || [];
    if (bubbleHeaders.length === 0) return { messages: [] };

    // Query all bubbles for this composer in one go
    const bubbleRows = execFileSync('sqlite3', [
      '-separator', '\t',
      CURSOR_GLOBAL_DB,
      "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:" + cleanId + ":%'"
    ], { encoding: 'utf8', timeout: 10000, maxBuffer: 50 * 1024 * 1024, windowsHide: true }).trim();

    if (!bubbleRows) return { messages: [] };

    // Build bubbleId -> data map
    const bubbleMap = {};
    for (const row of bubbleRows.split('\n')) {
      const tabIdx = row.indexOf('\t');
      if (tabIdx < 0) continue;
      const key = row.slice(0, tabIdx);
      const value = row.slice(tabIdx + 1);
      // key format: bubbleId:<composerId>:<bubbleId>
      const parts = key.split(':');
      const bubbleId = parts[2];
      if (!bubbleId) continue;
      try {
        bubbleMap[bubbleId] = JSON.parse(value);
      } catch {}
    }

    // Iterate in conversation order
    for (const header of bubbleHeaders) {
      const bubble = bubbleMap[header.bubbleId];
      if (!bubble) continue;

      // type 1 = user, type 2 = assistant
      const bType = bubble.type;
      if (bType !== 1 && bType !== 2) continue;

      const role = bType === 1 ? 'user' : 'assistant';
      let text = bubble.text || '';
      text = text.replace(/<\/?user_query>/g, '').replace(/<\/?tool_call>/g, '').trim();
      if (!text) continue;

      messages.push({ role: role, content: text.slice(0, 2000), uuid: '' });
    }
  } catch {}

  return { messages: messages.slice(0, 200) };
}

function parseCodexSessionFile(sessionFile) {
  if (!fs.existsSync(sessionFile)) return null;

  let stat;
  let lines;
  try {
    stat = fs.statSync(sessionFile);
    lines = readLines(sessionFile);
  } catch {
    return null;
  }

  let projectPath = '';
  let msgCount = 0;
  let userMsgCount = 0;
  let firstMsg = '';
  let firstTs = Infinity;
  let lastTs = -Infinity;
  const mcpSet = new Set();

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const ts = parseEntryTimestampMs(entry);
      if (Number.isFinite(ts) && ts > 0) {
        if (ts < firstTs) firstTs = ts;
        if (ts > lastTs) lastTs = ts;
      }

      if (entry.type === 'session_meta' && entry.payload && entry.payload.cwd && !projectPath) {
        projectPath = entry.payload.cwd;
        continue;
      }

      if (entry.type !== 'response_item' || !entry.payload) continue;

      // MCP function_call extraction
      if (entry.payload.type === 'function_call') {
        const name = entry.payload.name || '';
        if (name.startsWith('mcp__')) {
          const parts = name.split('__');
          if (parts.length >= 3) mcpSet.add(parts[1]);
        }
        continue;
      }

      const role = entry.payload.role;
      if (role !== 'user' && role !== 'assistant') continue;

      const content = extractContent(entry.payload.content);
      if (!content || isSystemMessage(content)) continue;

      msgCount++;
      if (role === 'user') userMsgCount++;
      if (!firstMsg) firstMsg = content.slice(0, 200);
    } catch {}
  }

  const fallbackTs = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : Date.now();
  if (!Number.isFinite(firstTs)) firstTs = fallbackTs;
  if (!Number.isFinite(lastTs)) lastTs = firstTs;

  return {
    projectPath,
    msgCount,
    userMsgCount,
    firstMsg,
    firstTs,
    lastTs,
    fileSize: stat.size,
    mcpServers: Array.from(mcpSet),
  };
}

function scanCodexSessions() {
  const sessions = [];
  const codexTitles = parseCodexSessionIndex(CODEX_DIR);
  const importedFromClaude = parseCodexExternalImports(CODEX_DIR);
  const codexHistory = path.join(CODEX_DIR, 'history.jsonl');
  if (fs.existsSync(codexHistory)) {
    const lines = readLines(codexHistory);
    for (const line of lines) {
      try {
        const d = JSON.parse(line);
        // Codex uses session_id, ts (seconds), text
        const sid = d.session_id || d.sessionId || d.id;
        if (!sid) continue;
        if (importedFromClaude.has(sid)) continue; // skip — original Claude file loaded separately
        const parsedTs = parseEntryTimestampMs(d);
        const ts = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Date.now();
        if (!sessions.find(s => s.id === sid)) {
          sessions.push({
            id: sid,
            tool: 'codex',
            project: d.project || d.cwd || '',
            project_short: (d.project || d.cwd || '').replace(os.homedir(), '~'),
            session_name: codexTitles[sid] || '',
            first_ts: ts,
            last_ts: ts,
            messages: 1,
            first_message: d.text || d.display || d.prompt || '',
            has_detail: false,
            file_size: 0,
            detail_messages: 0,
          });
        }
      } catch {}
    }
  }

  // Enrich with session files from ~/.codex/sessions/
  const codexSessionsDir = path.join(CODEX_DIR, 'sessions');
  if (fs.existsSync(codexSessionsDir)) {
    try {
      // Walk year/month/day directories
      const files = [];
      const walkDir = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walkDir(full);
          else if (entry.name.endsWith('.jsonl')) files.push(full);
        }
      };
      walkDir(codexSessionsDir);

      for (const f of files) {
        // Extract session ID from filename (rollout-DATE-UUID.jsonl)
        const basename = path.basename(f, '.jsonl');
        const uuidMatch = basename.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/);
        if (!uuidMatch) continue;
        const sid = uuidMatch[1];
        if (importedFromClaude.has(sid)) continue; // skip — original Claude file loaded separately
        const summary = parseCodexSessionFile(f);
        if (!summary) continue;

        const existing = sessions.find(s => s.id === sid);
        if (existing) {
          existing.has_detail = true;
          existing.file_size = summary.fileSize;
          existing.messages = summary.msgCount;
          existing.detail_messages = summary.msgCount;
          existing.user_messages = summary.userMsgCount || 0;
          if (codexTitles[sid]) {
            existing.session_name = codexTitles[sid];
          } else if (summary.firstMsg && !existing.first_message) {
            existing.first_message = summary.firstMsg;
          }
          if (summary.projectPath && !existing.project) {
            existing.project = summary.projectPath;
            existing.project_short = summary.projectPath.replace(os.homedir(), '~');
          }
          existing.first_ts = Math.min(existing.first_ts, summary.firstTs);
          existing.last_ts = Math.max(existing.last_ts, summary.lastTs);
          if (summary.mcpServers && summary.mcpServers.length > 0) {
            existing.mcp_servers = summary.mcpServers;
          }
        } else {
          sessions.push({
            id: sid,
            tool: 'codex',
            project: summary.projectPath,
            project_short: summary.projectPath ? summary.projectPath.replace(os.homedir(), '~') : '',
            session_name: codexTitles[sid] || '',
            first_ts: summary.firstTs,
            last_ts: summary.lastTs,
            messages: summary.msgCount,
            first_message: summary.firstMsg || '',
            has_detail: true,
            file_size: summary.fileSize,
            detail_messages: summary.msgCount,
            user_messages: summary.userMsgCount || 0,
            mcp_servers: summary.mcpServers || [],
            skills: [],
          });
        }
      }
    } catch {}
  }

  return sessions;
}

// ── Git root resolver ───────────────────────────────────────
//
// Priority order for determining the git root of a session:
//   1. worktree-state.originalCwd — written by Claude Code into the JSONL when
//      the session runs inside a git worktree. Container-safe: no git required.
//   2. git rev-parse --show-toplevel — resolves the root at runtime. Fails
//      gracefully (returns '') in containerized setups where git repos are not
//      mounted; the try/catch ensures it never crashes the server.
//   3. Path heuristic in the frontend (getGitProjectName) — parses /.claude/worktrees/
//      from the session cwd string. Works without git for standard worktree layouts.

const _gitRootCache = {};
// v2: collapses worktrees to main repo + ignores $HOME-as-git-root.
const GIT_ROOT_CACHE_FILE = path.join(os.tmpdir(), 'codbash-gitroot-cache.json');
let _gitRootDiskCache = null;

function _loadGitRootDiskCache() {
  if (_gitRootDiskCache) return;
  try {
    if (fs.existsSync(GIT_ROOT_CACHE_FILE)) {
      _gitRootDiskCache = JSON.parse(fs.readFileSync(GIT_ROOT_CACHE_FILE, 'utf8'));
      // Pre-fill memory cache from disk
      Object.assign(_gitRootCache, _gitRootDiskCache);
    }
  } catch {}
  if (!_gitRootDiskCache) _gitRootDiskCache = {};
}

function _saveGitRootDiskCache() {
  try {
    atomicWriteJson(GIT_ROOT_CACHE_FILE, _gitRootCache);
  } catch {}
}

// Parse first `worktree <path>` entry from `git worktree list --porcelain`.
// The first record is always the main worktree, so a session living inside any
// linked worktree collapses to the main repo's identity. Returns '' for bare
// repos (a `bare` line inside the first record) since they have no working tree.
function _parseMainWorktree(porcelain) {
  if (!porcelain) return '';
  let candidate = '';
  for (const line of porcelain.split('\n')) {
    if (candidate && line === 'bare') return '';
    if (candidate && line === '') return candidate;
    if (!candidate && line.startsWith('worktree ')) {
      candidate = line.slice('worktree '.length).trim();
    }
  }
  return candidate;
}

function resolveGitRoot(projectPath) {
  if (!projectPath) return '';
  _loadGitRootDiskCache();
  if (_gitRootCache[projectPath] !== undefined) return _gitRootCache[projectPath];
  // Skip remote/non-existent paths
  if (!fs.existsSync(projectPath)) {
    _gitRootCache[projectPath] = '';
    return '';
  }
  const opts = { encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
  let root = '';
  try {
    const porcelain = execFileSync('git', ['-C', projectPath, 'worktree', 'list', '--porcelain'], opts);
    root = _parseMainWorktree(porcelain);
  } catch {}
  if (!root) {
    try {
      root = execFileSync('git', ['-C', projectPath, 'rev-parse', '--show-toplevel'], opts).trim();
    } catch {}
  }
  // Bare repos report the .git dir itself; treat them as "no working tree" so
  // downstream code doesn't try to read files from a bare path.
  if (root && /\.git\/?$/.test(root)) root = '';
  // Normalize symlinks so /var and /private/var on macOS produce one cache key
  // for the same physical directory — otherwise the same project shows twice.
  if (root) {
    try { root = fs.realpathSync(root); } catch {}
  }
  // An accidental .git at $HOME (e.g. a dotfiles repo) would otherwise leak its
  // remote onto every session whose only crime was being launched from home.
  // On Windows, normalize separators + case so C:\Users\foo == C:/users/FOO.
  if (root) {
    const norm = (p) => process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p;
    const rootKey = norm(root);
    if (ALL_HOMES.some(h => norm(h) === rootKey)) root = '';
  }
  _gitRootCache[projectPath] = root;
  return root;
}

const _gitInfoCache = {};
const GIT_INFO_CACHE_TTL = 30000; // 30 seconds

function getProjectGitInfo(projectPath) {
  if (!projectPath || !fs.existsSync(projectPath)) return null;
  if (process.platform === 'win32') return null;

  const now = Date.now();
  const cached = _gitInfoCache[projectPath];
  if (cached && (now - cached._ts) < GIT_INFO_CACHE_TTL) return cached;

  const gitRoot = resolveGitRoot(projectPath);
  if (!gitRoot) return null;

  const cwd = gitRoot;
  const opts = { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
  const info = { gitRoot, branch: '', remoteUrl: '', lastCommit: '', lastCommitDate: '', isDirty: false, _ts: now };

  try { info.branch = execFileSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], opts).trim(); } catch {}
  try { info.remoteUrl = execFileSync('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], opts).trim(); } catch {}
  try {
    const log = execFileSync('git', ['-C', cwd, 'log', '-1', '--format=%h %s'], opts).trim();
    if (log) {
      const sp = log.indexOf(' ');
      info.lastCommit = sp > 0 ? log.slice(sp + 1).slice(0, 80) : log;
      info.lastCommitHash = sp > 0 ? log.slice(0, sp) : '';
    }
  } catch {}
  try { info.lastCommitDate = execFileSync('git', ['-C', cwd, 'log', '-1', '--format=%ci'], opts).trim(); } catch {}
  try {
    const status = execFileSync('git', ['-C', cwd, 'status', '--porcelain'], opts).trim();
    info.isDirty = status.length > 0;
  } catch {}

  _gitInfoCache[projectPath] = info;
  return info;
}

// ── Public API ─────────────────────────────────────────────

let _sessionsCache = null;
let _sessionsCacheTs = 0;
const SESSIONS_CACHE_TTL = 60000; // 60 seconds — hot cache, invalidated by file changes

// Track file mtimes for smart invalidation
let _historyMtime = 0;
let _historySize = 0;
let _projectsDirMtime = 0;
let _copilotDirMtime = 0;
let _copilotJbDirMtime = 0;
let _projectsSubDirMtimes = {}; // { subDirPath: mtimeMs }
let _projectFileMtimes = {}; // { filePath: mtimeMs }
let _projectFileSizes = {};  // { filePath: size }
let _cursorGlobalDbMtime = 0;
let _cursorGlobalDbSize = 0;
let _cursorProjectsDirMtime = 0;
let _opencodeDbMtime = 0;
let _opencodeDbSize = 0;
let _extraOpencodeDbMtimes = {};
let _extraOpencodeDbSizes = {};
let _kiloDbMtime = 0;
let _kiloDbSize = 0;
let _extraKiloDbMtimes = {};
let _extraKiloDbSizes = {};
let _kiroDbMtime = 0;
let _kiroDbSize = 0;
let _extraKiroDbMtimes = {};
let _extraKiroDbSizes = {};
let _qwenFileMtimes = {};
let _qwenFileSizes = {};
let _codexHistoryMtime = 0;
let _codexHistorySize = 0;
let _codexIndexMtime = 0;
let _codexIndexSize = 0;
let _codexImportsLedgerMtime = 0;
let _codexImportsLedgerSize = 0;
let _codexSessionsDirMtimes = {}; // { dayDirPath: mtimeMs } — shallow leaf dirs under ~/.codex/sessions
// Stashed result of the most recent _codexDayDirMtimes() walk during a rescan
// check. Reused by _updateScanMarkers() to avoid a second filesystem walk
// (which would race against the first and yield inconsistent snapshots).
let _codexDayDirMtimesPending = null;
let _piOmpSessionDirMtimes = {};
let _piOmpSessionDirMtimesPending = null;

function _piSessionDirMtimes(agentDirs) {
  const out = {};
  for (const agentDir of agentDirs) {
    const root = path.join(agentDir, 'sessions');
    if (!fs.existsSync(root)) continue;
    function walk(dir, depth) {
      let entries;
      try {
        const st = fs.lstatSync(dir);
        if (st.isSymbolicLink()) return;
        out[dir] = st.mtimeMs;
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch { return; }
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          try {
            const st = fs.lstatSync(fullPath);
            out[fullPath] = st.mtimeMs + ':' + st.size;
          } catch {}
        } else if (entry.isDirectory() && depth < 3) {
          walk(fullPath, depth + 1);
        }
      }
    }
    walk(root, 0);
  }
  return out;
}

// Collect mtimes of YYYY/MM/DD leaf dirs under ~/.codex/sessions.
// Returns { [dayDirPath]: mtimeMs } — fingerprint used for cache invalidation.
function _codexDayDirMtimes() {
  const out = {};
  const root = path.join(CODEX_DIR, 'sessions');
  if (!fs.existsSync(root)) return out;
  try {
    for (const y of fs.readdirSync(root, { withFileTypes: true })) {
      if (!y.isDirectory()) continue;
      const yPath = path.join(root, y.name);
      let mDir;
      try { mDir = fs.readdirSync(yPath, { withFileTypes: true }); } catch { continue; }
      for (const m of mDir) {
        if (!m.isDirectory()) continue;
        const mPath = path.join(yPath, m.name);
        let dDir;
        try { dDir = fs.readdirSync(mPath, { withFileTypes: true }); } catch { continue; }
        for (const d of dDir) {
          if (!d.isDirectory()) continue;
          const dPath = path.join(mPath, d.name);
          try { out[dPath] = fs.statSync(dPath).mtimeMs; } catch {}
        }
      }
    }
  } catch {}
  return out;
}

function _sessionsNeedRescan() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const st = fs.statSync(HISTORY_FILE);
      if (st.mtimeMs !== _historyMtime || st.size !== _historySize) return true;
    }
    if (fs.existsSync(PROJECTS_DIR)) {
      const st = fs.statSync(PROJECTS_DIR);
      if (st.mtimeMs !== _projectsDirMtime) return true;
      for (const entry of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const subDir = path.join(PROJECTS_DIR, entry.name);
        const subSt = fs.statSync(subDir);
        if (subSt.mtimeMs !== (_projectsSubDirMtimes[subDir] || 0)) return true;
        for (const fileEntry of fs.readdirSync(subDir, { withFileTypes: true })) {
          if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
          const filePath = path.join(subDir, fileEntry.name);
          const fileSt = fs.statSync(filePath);
          if (fileSt.mtimeMs !== (_projectFileMtimes[filePath] || 0) || fileSt.size !== (_projectFileSizes[filePath] || 0)) return true;
        }
      }
    }
    if (fs.existsSync(COPILOT_SESSION_DIR)) {
      const st = fs.statSync(COPILOT_SESSION_DIR);
      if (st.mtimeMs !== _copilotDirMtime) return true;
    }
    if (fs.existsSync(COPILOT_JB_DIR)) {
      const st = fs.statSync(COPILOT_JB_DIR);
      if (st.mtimeMs !== _copilotJbDirMtime) return true;
    }
    if (fs.existsSync(CURSOR_GLOBAL_DB)) {
      const st = fs.statSync(CURSOR_GLOBAL_DB);
      if (st.mtimeMs !== _cursorGlobalDbMtime || st.size !== _cursorGlobalDbSize) return true;
    }
    if (fs.existsSync(CURSOR_PROJECTS)) {
      const st = fs.statSync(CURSOR_PROJECTS);
      if (st.mtimeMs !== _cursorProjectsDirMtime) return true;
    }
    if (fs.existsSync(OPENCODE_DB)) {
      const st = fs.statSync(OPENCODE_DB);
      if (st.mtimeMs !== _opencodeDbMtime || st.size !== _opencodeDbSize) return true;
    }
    for (const db of EXTRA_OPENCODE_DBS) {
      if (fs.existsSync(db)) {
        const st = fs.statSync(db);
        if (st.mtimeMs !== (_extraOpencodeDbMtimes[db] || 0) || st.size !== (_extraOpencodeDbSizes[db] || 0)) return true;
      }
    }
    if (fs.existsSync(KILO_DB)) {
      const st = fs.statSync(KILO_DB);
      if (st.mtimeMs !== _kiloDbMtime || st.size !== _kiloDbSize) return true;
    }
    for (const db of EXTRA_KILO_DBS) {
      if (fs.existsSync(db)) {
        const st = fs.statSync(db);
        if (st.mtimeMs !== (_extraKiloDbMtimes[db] || 0) || st.size !== (_extraKiloDbSizes[db] || 0)) return true;
      }
    }
    if (fs.existsSync(KIRO_DB)) {
      const st = fs.statSync(KIRO_DB);
      if (st.mtimeMs !== _kiroDbMtime || st.size !== _kiroDbSize) return true;
    }
    for (const db of EXTRA_KIRO_DBS) {
      if (fs.existsSync(db)) {
        const st = fs.statSync(db);
        if (st.mtimeMs !== (_extraKiroDbMtimes[db] || 0) || st.size !== (_extraKiroDbSizes[db] || 0)) return true;
      }
    }
    if (fs.existsSync(QWEN_DIR)) {
      const qwenFiles = listQwenSessionFiles(QWEN_DIR);
      if (qwenFiles.length !== Object.keys(_qwenFileMtimes).length) return true;
      for (const f of qwenFiles) {
        if (!fs.existsSync(f)) return true;
        const st = fs.statSync(f);
        if (st.mtimeMs !== (_qwenFileMtimes[f] || 0) || st.size !== (_qwenFileSizes[f] || 0)) return true;
      }
    }
    const codexHistory = path.join(CODEX_DIR, 'history.jsonl');
    if (fs.existsSync(codexHistory)) {
      const st = fs.statSync(codexHistory);
      if (st.mtimeMs !== _codexHistoryMtime || st.size !== _codexHistorySize) return true;
    }
    const codexIndex = path.join(CODEX_DIR, 'session_index.jsonl');
    if (fs.existsSync(codexIndex)) {
      const st = fs.statSync(codexIndex);
      if (st.mtimeMs !== _codexIndexMtime || st.size !== _codexIndexSize) return true;
    }
    const codexLedger = path.join(CODEX_DIR, 'external_agent_session_imports.json');
    if (fs.existsSync(codexLedger)) {
      const st = fs.statSync(codexLedger);
      if (st.mtimeMs !== _codexImportsLedgerMtime || st.size !== _codexImportsLedgerSize) return true;
    } else if (_codexImportsLedgerMtime !== 0 || _codexImportsLedgerSize !== 0) {
      return true;
    }
    const dayMtimes = _codexDayDirMtimes();
    _codexDayDirMtimesPending = dayMtimes;
    const prevKeys = Object.keys(_codexSessionsDirMtimes);
    const curKeys = Object.keys(dayMtimes);
    if (prevKeys.length !== curKeys.length) return true;
    for (const k of curKeys) {
      if (dayMtimes[k] !== _codexSessionsDirMtimes[k]) return true;
    }
    const piDirMtimes = _piSessionDirMtimes([PI_AGENT_DIR, OMP_AGENT_DIR].concat(EXTRA_PI_AGENT_DIRS, EXTRA_OMP_AGENT_DIRS));
    _piOmpSessionDirMtimesPending = piDirMtimes;
    const prevPiKeys = Object.keys(_piOmpSessionDirMtimes);
    const curPiKeys = Object.keys(piDirMtimes);
    if (prevPiKeys.length !== curPiKeys.length) return true;
    for (const k of curPiKeys) {
      if (piDirMtimes[k] !== _piOmpSessionDirMtimes[k]) return true;
    }
  } catch {}
  return false;
}

function _updateScanMarkers() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const st = fs.statSync(HISTORY_FILE);
      _historyMtime = st.mtimeMs;
      _historySize = st.size;
    }
    if (fs.existsSync(PROJECTS_DIR)) {
      _projectsDirMtime = fs.statSync(PROJECTS_DIR).mtimeMs;
      _projectsSubDirMtimes = {};
      _projectFileMtimes = {};
      _projectFileSizes = {};
      for (const entry of fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const subDir = path.join(PROJECTS_DIR, entry.name);
        try {
          _projectsSubDirMtimes[subDir] = fs.statSync(subDir).mtimeMs;
          for (const fileEntry of fs.readdirSync(subDir, { withFileTypes: true })) {
            if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
            const filePath = path.join(subDir, fileEntry.name);
            try {
              const fileSt = fs.statSync(filePath);
              _projectFileMtimes[filePath] = fileSt.mtimeMs;
              _projectFileSizes[filePath] = fileSt.size;
            } catch {}
          }
        } catch {}
      }
    }
    if (fs.existsSync(COPILOT_SESSION_DIR)) {
      _copilotDirMtime = fs.statSync(COPILOT_SESSION_DIR).mtimeMs;
    }
    if (fs.existsSync(COPILOT_JB_DIR)) {
      _copilotJbDirMtime = fs.statSync(COPILOT_JB_DIR).mtimeMs;
    }
    if (fs.existsSync(CURSOR_GLOBAL_DB)) {
      const st = fs.statSync(CURSOR_GLOBAL_DB);
      _cursorGlobalDbMtime = st.mtimeMs;
      _cursorGlobalDbSize = st.size;
    }
    if (fs.existsSync(CURSOR_PROJECTS)) {
      _cursorProjectsDirMtime = fs.statSync(CURSOR_PROJECTS).mtimeMs;
    }
    if (fs.existsSync(OPENCODE_DB)) {
      const st = fs.statSync(OPENCODE_DB);
      _opencodeDbMtime = st.mtimeMs;
      _opencodeDbSize = st.size;
    }
    _extraOpencodeDbMtimes = {};
    _extraOpencodeDbSizes = {};
    for (const db of EXTRA_OPENCODE_DBS) {
      if (fs.existsSync(db)) {
        try {
          const st = fs.statSync(db);
          _extraOpencodeDbMtimes[db] = st.mtimeMs;
          _extraOpencodeDbSizes[db] = st.size;
        } catch {}
      }
    }
    if (fs.existsSync(KILO_DB)) {
      const st = fs.statSync(KILO_DB);
      _kiloDbMtime = st.mtimeMs;
      _kiloDbSize = st.size;
    }
    _extraKiloDbMtimes = {};
    _extraKiloDbSizes = {};
    for (const db of EXTRA_KILO_DBS) {
      if (fs.existsSync(db)) {
        try {
          const st = fs.statSync(db);
          _extraKiloDbMtimes[db] = st.mtimeMs;
          _extraKiloDbSizes[db] = st.size;
        } catch {}
      }
    }
    if (fs.existsSync(KIRO_DB)) {
      const st = fs.statSync(KIRO_DB);
      _kiroDbMtime = st.mtimeMs;
      _kiroDbSize = st.size;
    }
    _extraKiroDbMtimes = {};
    _extraKiroDbSizes = {};
    for (const db of EXTRA_KIRO_DBS) {
      if (fs.existsSync(db)) {
        try {
          const st = fs.statSync(db);
          _extraKiroDbMtimes[db] = st.mtimeMs;
          _extraKiroDbSizes[db] = st.size;
        } catch {}
      }
    }
    _qwenFileMtimes = {};
    _qwenFileSizes = {};
    if (fs.existsSync(QWEN_DIR)) {
      try {
        const qwenFiles = listQwenSessionFiles(QWEN_DIR);
        for (const f of qwenFiles) {
          try {
            const st = fs.statSync(f);
            _qwenFileMtimes[f] = st.mtimeMs;
            _qwenFileSizes[f] = st.size;
          } catch {}
        }
      } catch {}
    }
    const codexHistory = path.join(CODEX_DIR, 'history.jsonl');
    if (fs.existsSync(codexHistory)) {
      const st = fs.statSync(codexHistory);
      _codexHistoryMtime = st.mtimeMs;
      _codexHistorySize = st.size;
    } else {
      _codexHistoryMtime = 0; _codexHistorySize = 0;
    }
    const codexIndex = path.join(CODEX_DIR, 'session_index.jsonl');
    if (fs.existsSync(codexIndex)) {
      const st = fs.statSync(codexIndex);
      _codexIndexMtime = st.mtimeMs;
      _codexIndexSize = st.size;
    } else {
      _codexIndexMtime = 0; _codexIndexSize = 0;
    }
    const codexLedger = path.join(CODEX_DIR, 'external_agent_session_imports.json');
    if (fs.existsSync(codexLedger)) {
      const st = fs.statSync(codexLedger);
      _codexImportsLedgerMtime = st.mtimeMs;
      _codexImportsLedgerSize = st.size;
    } else {
      _codexImportsLedgerMtime = 0; _codexImportsLedgerSize = 0;
    }
    _codexSessionsDirMtimes = _codexDayDirMtimesPending || _codexDayDirMtimes();
    _codexDayDirMtimesPending = null;
    _piOmpSessionDirMtimes = _piOmpSessionDirMtimesPending || _piSessionDirMtimes([PI_AGENT_DIR, OMP_AGENT_DIR].concat(EXTRA_PI_AGENT_DIRS, EXTRA_OMP_AGENT_DIRS));
    _piOmpSessionDirMtimesPending = null;
  } catch {}
}

// Progressive loading: cursor vscdb sessions load in background
let _cursorVscdbSessions = null;
let _cursorVscdbLoading = false;

function _loadCursorVscdbInBackground() {
  if (_cursorVscdbLoading || _cursorVscdbSessions) return;
  if (!fs.existsSync(CURSOR_GLOBAL_DB)) { _cursorVscdbSessions = []; return; }
  _cursorVscdbLoading = true;

  // Workspace map from disk cache is instant (~1ms), only global DB query is slow
  const wsMap = buildCursorWorkspaceMap();
  const homedir = os.homedir();

  // Async sqlite3 queries — do NOT block the event loop
  // Query 1: session metadata, Query 2: exact user bubble count per composer
  const query = "SELECT json_extract(value, '$.composerId'), json_extract(value, '$.name'), json_extract(value, '$.createdAt'), json_extract(value, '$.lastUpdatedAt'), json_array_length(json_extract(value, '$.fullConversationHeadersOnly')) FROM cursorDiskKV WHERE key LIKE 'composerData:%'";

  const cp = require('child_process');
  cp.execFile('sqlite3', [
    '-separator', '\t', CURSOR_GLOBAL_DB, query
  ], { encoding: 'utf8', timeout: 15000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
  function(err, stdout) {
    // Query 2: user bubble counts + token totals per composer (combined for efficiency)
    const statsQuery = "SELECT substr(key, 10, 36) as cid, " +
      "sum(CASE WHEN json_extract(value, '$.type') = 1 THEN 1 ELSE 0 END), " +
      "sum(CASE WHEN json_extract(value, '$.tokenCount.inputTokens') > 0 THEN json_extract(value, '$.tokenCount.inputTokens') ELSE 0 END), " +
      "sum(CASE WHEN json_extract(value, '$.tokenCount.outputTokens') > 0 THEN json_extract(value, '$.tokenCount.outputTokens') ELSE 0 END) " +
      "FROM cursorDiskKV WHERE key LIKE 'bubbleId:%' GROUP BY cid";

    cp.execFile('sqlite3', [
      '-separator', '\t', CURSOR_GLOBAL_DB, statsQuery
    ], { encoding: 'utf8', timeout: 30000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
    function(err2, stdout2) {
    // Build per-composer stats from query 2
    const composerStats = {}; // { userCount, inputTokens, outputTokens }
    if (stdout2) {
      for (const row of stdout2.trim().split('\n')) {
        const cols = row.split('\t');
        if (cols.length < 4) continue;
        composerStats[cols[0]] = {
          userCount: parseInt(cols[1]) || 0,
          inputTokens: parseInt(cols[2]) || 0,
          outputTokens: parseInt(cols[3]) || 0,
        };
      }
    }

    // Build model map from composerData (query 1 already has this via the main query)
    // We need to add model to the main query — for now extract from sessions metadata
    // Query 3: models per composer (lightweight)
    const modelQuery = "SELECT json_extract(value, '$.composerId'), json_extract(value, '$.modelConfig.modelName') FROM cursorDiskKV WHERE key LIKE 'composerData:%'";

    cp.execFile('sqlite3', [
      '-separator', '\t', CURSOR_GLOBAL_DB, modelQuery
    ], { encoding: 'utf8', timeout: 10000, maxBuffer: 5 * 1024 * 1024, windowsHide: true },
    function(err3, stdout3) {
    const composerModels = {};
    if (stdout3) {
      for (const row of stdout3.trim().split('\n')) {
        const tabIdx = row.indexOf('\t');
        if (tabIdx > 0) composerModels[row.slice(0, tabIdx)] = row.slice(tabIdx + 1) || '';
      }
    }

    try {
      const results = [];
      const rows = (stdout || '').trim();
      if (rows) {
        for (const row of rows.split('\n')) {
          const cols = row.split('\t');
          if (cols.length < 5) continue;
          const composerId = cols[0];
          if (!composerId) continue;
          const msgCount = parseInt(cols[4]) || 0;
          if (msgCount === 0) continue;
          const projectPath = wsMap[composerId] || '';
          const stats = composerStats[composerId] || {};
          results.push({
            id: composerId,
            tool: 'cursor',
            project: projectPath,
            project_short: projectPath ? projectPath.replace(homedir, '~') : '',
            first_ts: parseInt(cols[2]) || 0,
            last_ts: parseInt(cols[3]) || parseInt(cols[2]) || 0,
            messages: msgCount,
            first_message: (cols[1] || '').slice(0, 200),
            has_detail: true,
            file_size: 0,
            detail_messages: msgCount,
            user_messages: stats.userCount || 0,
            _cursor_vscdb: true,
            _cursor_input_tokens: stats.inputTokens || 0,
            _cursor_output_tokens: stats.outputTokens || 0,
            _cursor_model: composerModels[composerId] || '',
          });
        }
      }
      _cursorVscdbSessions = results;
    } catch {
      _cursorVscdbSessions = [];
    }
    _cursorVscdbLoading = false;
    // Merge into existing cache instead of full invalidation
    if (_sessionsCache && _cursorVscdbSessions && _cursorVscdbSessions.length > 0) {
      const existingIds = new Set(_sessionsCache.map(function(s) { return s.id; }));
      const newSessions = [];
      for (var i = 0; i < _cursorVscdbSessions.length; i++) {
        var cs = _cursorVscdbSessions[i];
        if (existingIds.has(cs.id)) continue;
        cs.first_time = new Date(cs.first_ts).toLocaleString('sv-SE').slice(0, 16);
        cs.last_time = new Date(cs.last_ts).toLocaleString('sv-SE').slice(0, 16);
        var dt = new Date(cs.last_ts);
        cs.date = dt.getFullYear() + '-' + String(dt.getMonth()+1).padStart(2,'0') + '-' + String(dt.getDate()).padStart(2,'0');
        cs.git_root = '';
        if (!cs.mcp_servers) cs.mcp_servers = [];
        if (!cs.skills) cs.skills = [];
        newSessions.push(cs);
      }
      if (newSessions.length > 0) {
        _sessionsCache = _sessionsCache.concat(newSessions).sort(function(a, b) { return b.last_ts - a.last_ts; });
        // Keep the same cache timestamp — no full rebuild needed
      }
    } else {
      _sessionsCache = null;
      _sessionsCacheTs = 0;
    }
    }); // end execFile query 3 (models)
    }); // end execFile query 2 (stats)
  }); // end execFile query 1 (sessions)
}

function loadSessions() {
  const now = Date.now();
  if (_sessionsCache) {
    // Hot cache: return immediately only when the tracked files have not changed.
    if ((now - _sessionsCacheTs) < SESSIONS_CACHE_TTL && !_sessionsNeedRescan()) return _sessionsCache;
    // Extended cache: even after TTL, only rescan if files actually changed
    if (!_sessionsNeedRescan()) {
      _sessionsCacheTs = now; // extend TTL
      return _sessionsCache;
    }
  }
  const sessions = {};

  // Load Claude Code sessions
  if (fs.existsSync(HISTORY_FILE)) {
    const lines = readLines(HISTORY_FILE);
    for (const line of lines) {
      try {
        const d = JSON.parse(line);
        const sid = d.sessionId;
        if (!sid) continue;

        if (!sessions[sid]) {
          sessions[sid] = {
            id: sid,
            tool: 'claude',
            project: d.project || '',
            project_short: (d.project || '').replace(os.homedir(), '~'),
            session_name: '',
            first_ts: d.timestamp,
            last_ts: d.timestamp,
            messages: 0,
            first_message: '',
            _claude_dir: CLAUDE_DIR,
          };
        }

        const s = sessions[sid];
        s.last_ts = Math.max(s.last_ts, d.timestamp);
        s.first_ts = Math.min(s.first_ts, d.timestamp);
        s.messages++;

        if (d.display && d.display !== 'exit' && !s.first_message) {
          s.first_message = d.display.slice(0, 200);
        }
      } catch {}
    }
  }

  // Load Codex sessions
  if (fs.existsSync(CODEX_DIR)) {
    try {
      const codexSessions = scanCodexSessions();
      for (const cs of codexSessions) {
        sessions[cs.id] = cs;
      }
    } catch {}
  }

  // Load Qwen Code sessions
  if (fs.existsSync(QWEN_DIR)) {
    try {
      const qwenSessions = scanQwenSessions(QWEN_DIR);
      for (const qs of qwenSessions) {
        sessions[qs.id] = qs;
      }
    } catch {}
  }

  // Load Pi sessions
  if (fs.existsSync(PI_SESSIONS_DIR)) {
    try {
      const piSessions = scanPiSessions(PI_AGENT_DIR, 'pi');
      for (const ps of piSessions) {
        sessions[ps.id] = ps;
      }
    } catch {}
  }

  // Load OhMyPi sessions
  if (fs.existsSync(OMP_SESSIONS_DIR)) {
    try {
      const ompSessions = scanPiSessions(OMP_AGENT_DIR, 'ohmypi');
      for (const ps of ompSessions) {
        sessions[ps.id] = ps;
      }
    } catch {}
  }

  // Load OpenCode sessions
  try {
    const opencodeSessions = scanOpenCodeSessions();
    for (const ocs of opencodeSessions) {
      sessions[ocs.id] = ocs;
    }
  } catch {}

  // Load Cursor sessions
  try {
    const cursorSessions = scanCursorSessions();
    for (const cs of cursorSessions) {
      sessions[cs.id] = cs;
    }
  } catch {}

  // Load Kiro sessions
  try {
    const kiroSessions = scanKiroSessions();
    for (const ks of kiroSessions) {
      sessions[ks.id] = ks;
    }
} catch {}

  // Load Kiro CLI sessions (new format: ~/.kiro/sessions/cli/, since ~May 2026)
  try {
    const kiroCliSessions = scanKiroCliSessions();
    for (const ks of kiroCliSessions) {
      sessions[ks.id] = ks;
    }
  } catch {}

// Load Copilot CLI sessions
  try {
    const copilotSessions = scanCopilotCliSessions();
    for (const cs of copilotSessions) sessions[cs.id] = cs;
  } catch {}

// Load Kilo CLI sessions
  try {
    const kiloSessions = scanKiloCliSessions();
    for (const ks of kiloSessions) {
      sessions[ks.id] = ks;
    }
  } catch {}

// Load Copilot Chat sessions
  try {
    const copilotSessions = scanCopilotSessions();
    for (const cs of copilotSessions) {
      sessions[cs.id] = cs;
    }
  } catch {}

// WSL: also load from Windows-side dirs
  for (const extraClaudeDir of EXTRA_CLAUDE_DIRS) {
    try {
      const extraHistory = path.join(extraClaudeDir, 'history.jsonl');
      if (fs.existsSync(extraHistory)) {
        const lines = readLines(extraHistory);
        for (const line of lines) {
          let d;
          try {
            d = JSON.parse(line);
            const sid = d.sessionId;
            if (!sid) continue;
            if (!sessions[sid]) {
              sessions[sid] = {
                id: sid, tool: 'claude',
                project: d.project || '', project_short: (d.project || '').replace(os.homedir(), '~'),
                session_name: '',
                first_ts: d.timestamp, last_ts: d.timestamp,
                messages: 0, first_message: '',
                _claude_dir: extraClaudeDir,
              };
            }
          } catch {}
          if (!d || !d.sessionId) continue;
          const s = sessions[d.sessionId];
          if (s) { s.last_ts = Math.max(s.last_ts, d.timestamp); s.first_ts = Math.min(s.first_ts, d.timestamp); s.messages++; if (d.display && d.display !== 'exit' && !s.first_message) s.first_message = d.display.slice(0, 200); }
        }
      }
      // Scan extra projects dirs
      const extraProjects = path.join(extraClaudeDir, 'projects');
      if (fs.existsSync(extraProjects)) {
        for (const proj of fs.readdirSync(extraProjects)) {
          const projDir = path.join(extraProjects, proj);
          if (!fs.statSync(projDir).isDirectory()) continue;
          for (const file of fs.readdirSync(projDir)) {
            if (!file.endsWith('.jsonl')) continue;
            const sid = file.replace('.jsonl', '');
            const fp = path.join(projDir, file);
            if (sessions[sid]) {
              const summary = parseClaudeSessionFile(fp);
              if (summary) mergeClaudeSessionDetail(sessions[sid], summary, fp);
              else if (!sessions[sid].has_detail) {
                sessions[sid].has_detail = true;
                sessions[sid].file_size = fs.statSync(fp).size;
                sessions[sid]._session_file = fp;
              }
              continue;
            }
            const summary = parseClaudeSessionFile(fp);
            if (!summary) continue;
            sessions[sid] = {
              id: sid,
              tool: summary.tool,
              project: summary.projectPath,
              project_short: summary.projectPath.replace(os.homedir(), '~'),
              session_name: summary.customTitle || '',
              first_ts: summary.firstTs,
              last_ts: summary.lastTs,
              messages: summary.msgCount,
              first_message: summary.firstMsg || '',
              has_detail: true,
              file_size: summary.fileSize,
              detail_messages: summary.msgCount,
              _claude_dir: extraClaudeDir,
              _session_file: fp,
              worktree_original_cwd: summary.worktreeOriginalCwd || '',
              recap: summary.lastRecap || '',
            };
          }
        }
      }
    } catch {}
  }

  for (const extraQwenDir of EXTRA_QWEN_DIRS) {
    try {
      const qwenSessions = scanQwenSessions(extraQwenDir);
      for (const qs of qwenSessions) {
        sessions[qs.id] = qs;
      }
    } catch {}
  }

  for (const extraPiDir of EXTRA_PI_AGENT_DIRS) {
    try {
      const piSessions = scanPiSessions(extraPiDir, 'pi');
      for (const ps of piSessions) {
        sessions[ps.id] = ps;
      }
    } catch {}
  }

  for (const extraOmpDir of EXTRA_OMP_AGENT_DIRS) {
    try {
      const ompSessions = scanPiSessions(extraOmpDir, 'ohmypi');
      for (const ps of ompSessions) {
        sessions[ps.id] = ps;
      }
    } catch {}
  }

  // Enrich Claude sessions with detail file info
  // Build file index once to avoid O(sessions*projects) existsSync scans
  _buildSessionFileIndex();
  for (const [sid, s] of Object.entries(sessions)) {
    if (s.tool !== 'claude' && s.tool !== 'claude-ext') continue;
    let sessionFile = '';
    if (s._session_file) {
      sessionFile = s._session_file;
    } else {
      // Use pre-built index instead of scanning dirs
      const indexed = _sessionFileIndex[sid];
      if (indexed && indexed.format === 'claude') sessionFile = indexed.file;
    }

    if (sessionFile) {
      const summary = parseClaudeSessionFile(sessionFile);
      if (summary) mergeClaudeSessionDetail(s, summary, sessionFile);
      else {
        s.has_detail = true;
        try { s.file_size = fs.statSync(sessionFile).size; } catch { s.file_size = 0; }
        s._session_file = sessionFile;
      }
    } else if (!s.has_detail) {
      s.has_detail = false;
      s.file_size = 0;
      s.detail_messages = 0;
      s.mcp_servers = [];
      s.skills = [];
    }
  }

  // Scan project dirs for orphan sessions (e.g. Claude Extension sessions not in history.jsonl)
  if (fs.existsSync(PROJECTS_DIR)) {
    try {
      for (const proj of fs.readdirSync(PROJECTS_DIR)) {
        const projDir = path.join(PROJECTS_DIR, proj);
        if (!fs.statSync(projDir).isDirectory()) continue;
        for (const file of fs.readdirSync(projDir)) {
          if (!file.endsWith('.jsonl')) continue;
          const sid = file.replace('.jsonl', '');
          const filePath = path.join(projDir, file);
          if (sessions[sid]) {
            const summary = parseClaudeSessionFile(filePath);
            if (summary) mergeClaudeSessionDetail(sessions[sid], summary, filePath);
            continue;
          }
          const summary = parseClaudeSessionFile(filePath);
          if (!summary) continue;
          sessions[sid] = {
            id: sid,
            tool: summary.tool,
            project: summary.projectPath,
            project_short: summary.projectPath.replace(os.homedir(), '~'),
            session_name: summary.customTitle || '',
            first_ts: summary.firstTs,
            last_ts: summary.lastTs,
            messages: summary.msgCount,
            first_message: summary.firstMsg || '',
            has_detail: true,
            file_size: summary.fileSize,
            detail_messages: summary.msgCount,
            mcp_servers: summary.mcpServers,
            skills: summary.skills,
            _claude_dir: CLAUDE_DIR,
            _session_file: filePath,
            worktree_original_cwd: summary.worktreeOriginalCwd || '',
            recap: summary.lastRecap || '',
          };
        }
      }
    } catch {}
  }

  // Ensure all sessions have mcp_servers/skills (defaults for non-Claude)
  for (const s of Object.values(sessions)) {
    if (!s.mcp_servers) s.mcp_servers = [];
    if (!s.skills) s.skills = [];
  }

  // Merge background-loaded Cursor vscdb sessions (progressive loading)
  const existingIds = new Set(Object.keys(sessions));
  if (_cursorVscdbSessions) {
    for (const cs of _cursorVscdbSessions) {
      if (!existingIds.has(cs.id)) sessions[cs.id] = cs;
    }
  } else {
    // Kick off background loading if not started yet
    _loadCursorVscdbInBackground();
  }

  const result = Object.values(sessions).sort((a, b) => b.last_ts - a.last_ts);

  // Collect unique project paths and resolve git roots in one pass
  const uniquePaths = [...new Set(result.map(s => s.project).filter(Boolean))];
  for (const p of uniquePaths) resolveGitRoot(p);

  for (const s of result) {
    s.first_time = new Date(s.first_ts).toLocaleString('sv-SE').slice(0, 16);
    s.last_time = new Date(s.last_ts).toLocaleString('sv-SE').slice(0, 16);
    const dt = new Date(s.last_ts);
    s.date = dt.getFullYear() + '-' + String(dt.getMonth()+1).padStart(2,'0') + '-' + String(dt.getDate()).padStart(2,'0');
    // Priority: worktree-state.originalCwd (container-safe) > git rev-parse > path heuristic (frontend)
    s.git_root = s.worktree_original_cwd || (s.project ? (_gitRootCache[s.project] || '') : '');
  }

  // Flag for frontend: true = cursor vscdb still loading, will have more data soon
  result._loading = !_cursorVscdbSessions && _cursorVscdbLoading;

  // Flush disk caches
  _saveParsedDiskCache();
  _saveGitRootDiskCache();
  _updateScanMarkers();

  _sessionsCache = result;
  _sessionsCacheTs = Date.now();
  return result;
}

function loadSessionDetail(sessionId, project) {
  const found = findSessionFile(sessionId, project);
  if (!found) return { error: 'Session file not found', messages: [] };

  // OpenCode uses SQLite
  if (found.format === 'opencode') {
    return loadOpenCodeDetail(sessionId);
  }

  // Cursor
  if (found.format === 'cursor') {
    return loadCursorDetail(sessionId);
  }

  // Qwen
  if (found.format === 'qwen') {
    return loadQwenDetail(sessionId, found.file, { maxMessages: 200 });
  }

  // OhMyPi
  if (found.format === 'pi') {
    return loadPiDetail(sessionId, found.file, { maxMessages: 200 });
  }

  // Kiro uses SQLite
  if (found.format === 'kiro') {
    return loadKiroDetail(sessionId);
  }
  if (found.format === 'kiro-cli') {
    return loadKiroCliDetail(sessionId);
  }

// Copilot CLI uses JSONL events
  if (found.format === 'copilot') {
    return loadCopilotCliDetail(sessionId);
  }

  // Kilo CLI uses SQLite
  if (found.format === 'kilo') {
    return loadKiloCliDetail(sessionId);
  }

  // Copilot Chat (JSON/JSONL)
  if (found.format === 'copilot-chat') {
    return loadCopilotDetail(sessionId);
  }

  const messages = [];
  const lines = readLines(found.file);

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);

      if (found.format === 'claude') {
        if (entry.type === 'user' || entry.type === 'assistant') {
          const rawContent = (entry.message || {}).content;
          const content = extractContent(rawContent);
          if (content) {
            const msg = { role: entry.type, content: content.slice(0, 2000), uuid: entry.uuid || '' };
            if (entry.type === 'user') {
              if (isFilteredClaudeStructuredMessage(content)) continue;
              const structured = parseStructuredMessage('claude', entry.type, content, entry);
              if (structured) msg.structured = structured;
            }
            if (entry.type === 'assistant') {
              if (Array.isArray(rawContent)) {
                const tools = extractTools(rawContent);
                if (tools.length > 0) msg.tools = tools;
              }
            }
            messages.push(msg);
          }
        }
        if (entry.type === 'queue-operation') {
          const content = extractContent(entry.content);
          if (content) {
            const structured = parseStructuredMessage('claude', 'queue', content, entry);
            if (structured) {
              messages.push({
                role: 'queue',
                content: content.slice(0, 2000),
                uuid: entry.uuid || '',
                structured: structured,
              });
            }
          }
        }
      } else {
        // Codex format: response_item with payload
        if (entry.type === 'response_item' && entry.payload) {
          const pType = entry.payload.type;
          const role = entry.payload.role;
          if (role === 'user' || role === 'assistant') {
            const content = extractContent(entry.payload.content);
            if (content && !isSystemMessage(content)) {
              const msg = { role: role, content: content.slice(0, 2000), uuid: '' };
              const structured = parseStructuredMessage('codex', role, content, entry);
              if (structured) msg.structured = structured;
              messages.push(msg);
            }
          }
          // Codex function_call → attach as tool to last assistant message
          if (pType === 'function_call') {
            const name = entry.payload.name || '';
            if (name.startsWith('mcp__')) {
              const parts = name.split('__');
              if (parts.length >= 3) {
                const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
                if (lastMsg && lastMsg.role === 'assistant') {
                  if (!lastMsg.tools) lastMsg.tools = [];
                  if (!lastMsg._toolSeen) lastMsg._toolSeen = new Set();
                  const tool = parts.slice(2).join('__');
                  const key = 'mcp:' + parts[1] + ':' + tool;
                  if (!lastMsg._toolSeen.has(key)) {
                    lastMsg._toolSeen.add(key);
                    lastMsg.tools.push({ type: 'mcp', server: parts[1], tool: tool });
                  }
                }
              }
            }
          }
        }
      }
    } catch {}
  }

  // Clean up internal markers from Codex
  for (const m of messages) {
    if (m._toolSeen) delete m._toolSeen;
  }

  return { messages: messages.slice(0, 200) };
}

function deleteSession(sessionId, project) {
  if (!sessionId || typeof sessionId !== 'string' || sessionId.trim() === '' || sessionId === '.' || sessionId === '..') {
    throw new Error('Invalid session ID specified for deletion');
  }
  const deleted = [];
  let found = findSessionFile(sessionId, project);

  if (found && found.format === 'qwen' && fs.existsSync(found.file)) {
    fs.unlinkSync(found.file);
    deleted.push('session file');

    const chatDir = path.dirname(found.file);
    try {
      if (fs.existsSync(chatDir) && fs.readdirSync(chatDir).length === 0) {
        fs.rmdirSync(chatDir);
      }
      const projectDir = path.dirname(chatDir);
      if (fs.existsSync(projectDir) && fs.readdirSync(projectDir).length === 0) {
        fs.rmdirSync(projectDir);
      }
    } catch {}

    return deleted;
  }

  // Try SQLite agents first (Kilo, OpenCode)
  found = findSessionFile(sessionId, project);
  if (found && found.format === 'kilo') {
    try {
      const safeId = /^[a-zA-Z0-9_-]+$/.test(sessionId) ? sessionId : '';
      if (!safeId) return deleted;
      execFileSync('sqlite3', [KILO_DB,
        `DELETE FROM part WHERE message_id IN (SELECT id FROM message WHERE session_id = '${safeId}');` +
        `DELETE FROM message WHERE session_id = '${safeId}';` +
        `DELETE FROM session WHERE id = '${safeId}';`
      ], { timeout: 5000, windowsHide: true });
      deleted.push('kilo db records');
    } catch {}
    return deleted;
  }
  if (found && found.format === 'opencode') {
    try {
      const safeId = /^[a-zA-Z0-9_-]+$/.test(sessionId) ? sessionId : '';
      if (!safeId) return deleted;
      execFileSync('sqlite3', [OPENCODE_DB,
        `DELETE FROM part WHERE message_id IN (SELECT id FROM message WHERE session_id = '${safeId}');` +
        `DELETE FROM message WHERE session_id = '${safeId}';` +
        `DELETE FROM session WHERE id = '${safeId}';`
      ], { timeout: 5000, windowsHide: true });
      deleted.push('opencode db records');
    } catch {}
    return deleted;
  }

  // 1. Remove session JSONL file from project dir
  const projectKey = claudeProjectKey(project);
  const sessionFile = path.join(PROJECTS_DIR, projectKey, `${sessionId}.jsonl`);
  if (fs.existsSync(sessionFile)) {
    fs.unlinkSync(sessionFile);
    deleted.push('session file');
  }

  // Also remove companion directory if exists (some sessions have one)
  const sessionDir = path.join(PROJECTS_DIR, projectKey, sessionId);
  if (fs.existsSync(sessionDir) && fs.statSync(sessionDir).isDirectory()) {
    fs.rmSync(sessionDir, { recursive: true });
    deleted.push('session dir');
  }

  // 2. Remove entries from history.jsonl
  if (fs.existsSync(HISTORY_FILE)) {
    const lines = readLines(HISTORY_FILE);
    const filtered = lines.filter(line => {
      try {
        const d = JSON.parse(line);
        return d.sessionId !== sessionId;
      } catch { return true; }
    });
    if (filtered.length < lines.length) {
      fs.writeFileSync(HISTORY_FILE, filtered.join('\n') + '\n');
      deleted.push(`${lines.length - filtered.length} history entries`);
    }
  }

  // 3. Remove session-env file if exists
  const envFile = path.join(CLAUDE_DIR, 'session-env', `${sessionId}.json`);
  if (fs.existsSync(envFile)) {
    fs.unlinkSync(envFile);
    deleted.push('env file');
  }

  return deleted;
}

function getGitCommits(projectDir, fromTs, toTs) {
  try {
    if (!projectDir || !fs.existsSync(projectDir)) {
      return [];
    }

    const afterDate = new Date(fromTs).toISOString();
    const beforeDate = new Date(toTs).toISOString();

    const output = execFileSync('git', [
      'log', '--oneline', `--after=${afterDate}`, `--before=${beforeDate}`
    ], { cwd: projectDir, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }).trim();

    if (!output) return [];

    return output.split('\n').map(line => {
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx === -1) return { hash: line, message: '' };
      return {
        hash: line.slice(0, spaceIdx),
        message: line.slice(spaceIdx + 1),
      };
    });
  } catch {
    return [];
  }
}

function exportSessionMarkdown(sessionId, project) {
  const found = findSessionFile(sessionId, project);

  // For non-Claude formats, use the detail loader for markdown export
  if (found && found.format !== 'claude') {
    const detail =
      found.format === 'cursor' ? loadCursorDetail(sessionId) :
      found.format === 'opencode' ? loadOpenCodeDetail(sessionId) :
      found.format === 'kiro' ? loadKiroDetail(sessionId) :
      found.format === 'kiro-cli' ? loadKiroCliDetail(sessionId) :
      found.format === 'kilo' ? loadKiloCliDetail(sessionId) :
      found.format === 'qwen' ? loadQwenDetail(sessionId, found.file) :
      found.format === 'pi' ? loadPiDetail(sessionId, found.file) :
      null;
    if (detail && detail.messages && detail.messages.length > 0) {
      const parts = [`# Session ${sessionId}\n\n**Project:** ${project || '(none)'}\n`];
      for (const msg of detail.messages) {
        const header = msg.role === 'user' ? '## User' : '## Assistant';
        parts.push(`\n${header}\n\n${msg.content}\n`);
      }
      return parts.join('');
    }
  }

  if (!found || found.format !== 'claude' || !fs.existsSync(found.file)) {
    return `# Session ${sessionId}\n\nSession file not found.\n`;
  }

  const sessionFile = found.file;
  const summary = parseClaudeSessionFile(sessionFile);
  const lines = readLines(sessionFile);
  const projectLabel = project || (summary && summary.projectPath) || '(none)';
  const parts = [`# Session ${sessionId}\n\n**Project:** ${projectLabel}\n`];

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' || entry.type === 'assistant') {
        const msg = entry.message || {};
        let content = msg.content || '';
        if (Array.isArray(content)) {
          content = content
            .map(b => (typeof b === 'string' ? b : (b.type === 'text' ? b.text : '')))
            .filter(Boolean)
            .join('\n');
        }
        const header = entry.type === 'user' ? '## User' : '## Assistant';
        parts.push(`\n${header}\n\n${content}\n`);
      }
    } catch {}
  }

  return parts.join('');
}

// ── Session Preview (first N messages, lightweight) ────────

// Session file index: sessionId -> file path (built once, avoids O(sessions*projects) scans)
let _sessionFileIndex = null;
let _sessionFileIndexTs = 0;
const SESSION_FILE_INDEX_TTL = 120000; // 2 minutes — dirs rarely change

function _buildSessionFileIndex() {
  const now = Date.now();
  if (_sessionFileIndex && (now - _sessionFileIndexTs) < SESSION_FILE_INDEX_TTL) return;

  _sessionFileIndex = {};
  // Index Claude project files
  const allProjectDirs = [PROJECTS_DIR];
  for (const extraDir of EXTRA_CLAUDE_DIRS) {
    allProjectDirs.push(path.join(extraDir, 'projects'));
  }
  for (const projDir of allProjectDirs) {
    if (!fs.existsSync(projDir)) continue;
    try {
      for (const proj of fs.readdirSync(projDir)) {
        const dir = path.join(projDir, proj);
        try {
          if (!fs.statSync(dir).isDirectory()) continue;
          for (const file of fs.readdirSync(dir)) {
            if (!file.endsWith('.jsonl')) continue;
            const sid = file.replace('.jsonl', '');
            if (!_sessionFileIndex[sid]) {
              _sessionFileIndex[sid] = { file: path.join(dir, file), format: 'claude' };
            }
          }
        } catch {}
      }
    } catch {}
  }

  // Index Cursor transcript files
  if (fs.existsSync(CURSOR_PROJECTS)) {
    try {
      for (const proj of fs.readdirSync(CURSOR_PROJECTS)) {
        const transcriptsDir = path.join(CURSOR_PROJECTS, proj, 'agent-transcripts');
        if (!fs.existsSync(transcriptsDir)) continue;
        try {
          for (const sessDir of fs.readdirSync(transcriptsDir)) {
            const f = path.join(transcriptsDir, sessDir, sessDir + '.jsonl');
            if (fs.existsSync(f)) _sessionFileIndex[sessDir] = { file: f, format: 'cursor' };
          }
        } catch {}
      }
    } catch {}
  }

  // Index Cursor chat files
  if (fs.existsSync(CURSOR_CHATS)) {
    try {
      for (const chatDir of fs.readdirSync(CURSOR_CHATS)) {
        const fullDir = path.join(CURSOR_CHATS, chatDir);
        try {
          if (!fs.statSync(fullDir).isDirectory()) continue;
          for (const f of fs.readdirSync(fullDir)) {
            if (f.endsWith('.jsonl') || f.endsWith('.json')) {
              _sessionFileIndex[chatDir] = { file: path.join(fullDir, f), format: 'cursor' };
              break;
            }
          }
        } catch {}
      }
    } catch {}
  }

  // Index Pi / OhMyPi session files
  for (const agentDir of [PI_AGENT_DIR, OMP_AGENT_DIR].concat(EXTRA_PI_AGENT_DIRS, EXTRA_OMP_AGENT_DIRS)) {
    const files = listPiSessionFiles(agentDir);
    for (const filePath of files) {
      const summary = parsePiSessionFile(filePath);
      if (summary && summary.sessionId && !_sessionFileIndex[summary.sessionId]) {
        _sessionFileIndex[summary.sessionId] = { file: filePath, format: 'pi' };
      }
    }
  }
  // Index Copilot chat session files
  if (fs.existsSync(VSCODE_WORKSPACE_STORAGE)) {
    try {
      const wsMap = buildCopilotWorkspaceMap();
      for (const hash of Object.keys(wsMap)) {
        const { chatDir } = wsMap[hash];
        try {
          for (const f of fs.readdirSync(chatDir)) {
            if (f.endsWith('.json') || f.endsWith('.jsonl')) {
              const sid = 'copilot-' + f.replace(/\.(json|jsonl)$/, '');
              if (!_sessionFileIndex[sid]) {
                _sessionFileIndex[sid] = { file: path.join(chatDir, f), format: 'copilot-chat' };
              }
            }
          }
        } catch {}
      }
    } catch {}
  }

  // Index Kiro CLI file-based sessions (~/.kiro/sessions/cli/, since ~May 2026)
  if (fs.existsSync(KIRO_SESSIONS_DIR)) {
    try {
      for (const entry of fs.readdirSync(KIRO_SESSIONS_DIR, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const f = entry.name;
        if (!f.endsWith('.jsonl')) continue;
        const sid = f.slice(0, -6);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)) continue;
        if (!_sessionFileIndex[sid]) {
          _sessionFileIndex[sid] = { file: path.join(KIRO_SESSIONS_DIR, f), format: 'kiro-cli', sessionId: sid };
        }
      }
    } catch {}
  }

  _sessionFileIndexTs = now;
}

function findSessionFile(sessionId, project) {
  _buildSessionFileIndex();

  // Fast index lookup. Use hasOwnProperty so a prototype key like '__proto__'
  // or 'constructor' can't return Object.prototype (a truthy non-record) and
  // crash callers that then read .file/.format off it.
  if (typeof sessionId === 'string' &&
      Object.prototype.hasOwnProperty.call(_sessionFileIndex, sessionId)) {
    return _sessionFileIndex[sessionId];
  }

  // Try Claude projects dir (direct path if project known)
  if (project) {
    const projectKey = claudeProjectKey(project);
    const claudeFile = path.join(PROJECTS_DIR, projectKey, `${sessionId}.jsonl`);
    if (fs.existsSync(claudeFile)) return { file: claudeFile, format: 'claude' };
  }

  // Extra Claude dirs and Cursor files are already in the index.
  // Only Codex (date tree) and SQLite agents need fallback lookup.

  // Try Codex sessions dir (walk year/month/day)
  const codexSessionsDir = path.join(CODEX_DIR, 'sessions');
  if (fs.existsSync(codexSessionsDir)) {
    const walkDir = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const result = walkDir(full);
          if (result) return result;
        } else if (entry.name.includes(sessionId) && entry.name.endsWith('.jsonl')) {
          return full;
        }
      }
      return null;
    };
    const codexFile = walkDir(codexSessionsDir);
    if (codexFile) return { file: codexFile, format: 'codex' };
  }

  const findQwenInProjects = (projectsDir) => {
    if (!fs.existsSync(projectsDir)) return null;

    const walkProjectDir = (dir, depth) => {
      if (depth < 0 || !fs.existsSync(dir)) return null;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const nested = walkProjectDir(full, depth - 1);
          if (nested) return nested;
        } else if (entry.name === `${sessionId}.jsonl`) {
          return full;
        }
      }
      return null;
    };

    if (project) {
      const projectKey = project.replace(/[^a-zA-Z0-9-]/g, '-');
      const directCandidates = [
        path.join(projectsDir, projectKey, 'chats', `${sessionId}.jsonl`),
        path.join(projectsDir, projectKey, 'sessions', `${sessionId}.jsonl`),
        path.join(projectsDir, projectKey, `${sessionId}.jsonl`),
      ];
      for (const candidate of directCandidates) {
        if (fs.existsSync(candidate)) return candidate;
      }

      const walked = walkProjectDir(path.join(projectsDir, projectKey), 2);
      if (walked) return walked;
    }

    for (const projectKey of fs.readdirSync(projectsDir)) {
      const projectDir = path.join(projectsDir, projectKey);
      if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) continue;

      const directCandidates = [
        path.join(projectDir, 'chats', `${sessionId}.jsonl`),
        path.join(projectDir, 'sessions', `${sessionId}.jsonl`),
        path.join(projectDir, `${sessionId}.jsonl`),
      ];
      for (const candidate of directCandidates) {
        if (fs.existsSync(candidate)) return candidate;
      }

      try {
        for (const subdir of ['chats', 'sessions']) {
          const dir = path.join(projectDir, subdir);
          if (!fs.existsSync(dir)) continue;
          for (const file of fs.readdirSync(dir)) {
            if (file === `${sessionId}.jsonl`) return path.join(dir, file);
          }
        }
      } catch {}

      const walked = walkProjectDir(projectDir, 2);
      if (walked) return walked;
    }

    return null;
  };

  const qwenFile = findQwenInProjects(path.join(QWEN_DIR, 'projects'));
  if (qwenFile) return { file: qwenFile, format: 'qwen' };

  for (const extraQwenDir of EXTRA_QWEN_DIRS) {
    const extraFile = findQwenInProjects(path.join(extraQwenDir, 'projects'));
    if (extraFile) return { file: extraFile, format: 'qwen' };
  }

  // Try OpenCode (SQLite — verify session exists in DB)
  if (fs.existsSync(OPENCODE_DB) && sessionId.startsWith('ses_')) {
    try {
      const check = execFileSync('sqlite3', [
        OPENCODE_DB,
        `SELECT COUNT(*) FROM session WHERE id = '${sessionId.replace(/'/g, "''")}';`
      ], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
      if (parseInt(check) > 0) {
        return { file: OPENCODE_DB, format: 'opencode', sessionId: sessionId };
      }
    } catch {}
  }

  // Cursor JSONL files are already in the index. Only check vscdb fallback.

  // Try Cursor global vscdb
  if (fs.existsSync(CURSOR_GLOBAL_DB)) {
    try {
      const cleanId = sessionId.replace(/'/g, "''");
      const check = execFileSync('sqlite3', [
        CURSOR_GLOBAL_DB,
        "SELECT COUNT(*) FROM cursorDiskKV WHERE key = 'composerData:" + cleanId + "'"
      ], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
      if (parseInt(check) > 0) {
        return { file: CURSOR_GLOBAL_DB, format: 'cursor', sessionId: sessionId };
      }
    } catch {}
  }

  // Try Kiro (SQLite)
  if (fs.existsSync(KIRO_DB)) {
    try {
      const check = execFileSync('sqlite3', [
        KIRO_DB,
        `SELECT COUNT(*) FROM conversations_v2 WHERE conversation_id = '${sessionId.replace(/'/g, "''")}';`
      ], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
      if (parseInt(check) > 0) {
        return { file: KIRO_DB, format: 'kiro', sessionId: sessionId };
      }
    } catch {}
  }

  // Try Kilo CLI (SQLite)
  if (fs.existsSync(KILO_DB) && sessionId.startsWith('ses_')) {
    try {
      const check = execFileSync('sqlite3', [
        KILO_DB,
        `SELECT COUNT(*) FROM session WHERE id = '${sessionId.replace(/'/g, "''")}';`
      ], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
      if (parseInt(check) > 0) {
        return { file: KILO_DB, format: 'kilo', sessionId: sessionId };
      }
    } catch {}
  }

  // Try Copilot CLI (VS Code session dir)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
    return null;
  }
  const copilotEventsPath = path.join(COPILOT_SESSION_DIR, sessionId, 'events.jsonl');
  if (fs.existsSync(copilotEventsPath)) {
    return { file: copilotEventsPath, format: 'copilot', sessionId: sessionId };
  }

  // Try Copilot CLI (JetBrains)
  try {
    const jbUuids = fs.readdirSync(COPILOT_JB_DIR);
    for (const uuid of jbUuids) {
      const p = path.join(COPILOT_JB_DIR, uuid, 'partition-1.jsonl');
      if (fs.existsSync(p)) {
        const text = fs.readFileSync(p, 'utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'partition.created' && ev.data && ev.data.conversationId === sessionId) {
              return { file: p, format: 'copilot', sessionId: sessionId };
            }
          } catch {}
        }
      }
    }
  } catch {}

  return null;
}

function isSystemMessage(text) {
  if (!text) return true;
  var t = text.trim();
  if (t === 'exit' || t === 'quit' || t === '/exit') return true;
  if (t.startsWith('<permissions')) return true;
  if (t.startsWith('<environment_context')) return true;
  if (t.startsWith('<collaboration_mode')) return true;
  if (t.startsWith('# AGENTS.md')) return true;
  if (t.startsWith('<INSTRUCTIONS>')) return true;
  // Codex developer role system prompts
  if (t.startsWith('You are Codex')) return true;
  if (t.startsWith('Filesystem sandboxing')) return true;
  return false;
}

// The folder Claude Code keeps a project's sessions in, under ~/.claude/projects
function claudeProjectKey(cwd) {
  const key = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (key.length <= 200) return key;
  // Longer names are cut and told apart by a hash of the full path
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = (hash * 31 + cwd.charCodeAt(i)) | 0;
  return `${key.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

function extractContent(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map(b => (typeof b === 'string' ? b : (b.text || b.input_text || '')))
      .filter(Boolean)
      .join('\n');
  }
  return String(raw);
}

const STRUCTURED_TAG_PATTERN = '[a-z_][a-z0-9_-]*';
const STRUCTURED_WRAPPER_RE = new RegExp('^<(' + STRUCTURED_TAG_PATTERN + ')>\\s*([\\s\\S]*?)\\s*</\\1>$', 'i');
const STRUCTURED_FIELD_RE = new RegExp('<(' + STRUCTURED_TAG_PATTERN + ')>([\\s\\S]*?)</\\1>', 'ig');
const FILTERED_CLAUDE_STRUCTURED_TAGS = new Set(['local-command-caveat']);
const CODEX_STRUCTURED_MESSAGE_FIELDS = {
  user_shell_command: [
    { field: 'command', max_length: 0 },
    { field: 'result', max_length: 1500 },
  ],
  user_action: [
    { field: 'context', max_length: 200 },
    { field: 'action', max_length: 0 },
    { field: 'results', max_length: 1500 },
  ],
};

const CLAUDE_STRUCTURED_MESSAGE_FIELDS = {
  slash_command: [
    { tag: 'command-name', field: 'command_name', max_length: 200 },
    { tag: 'command-message', field: 'command_message', max_length: 200 },
    { tag: 'command-args', field: 'command_args', max_length: 500, required: false },
  ],
  bash_result: [
    { tag: 'bash-stdout', field: 'stdout', max_length: 1500, required: false },
    { tag: 'bash-stderr', field: 'stderr', max_length: 1500, required: false },
  ],
  task_notification: [
    { tag: 'task-id', field: 'task_id', max_length: 120 },
    { tag: 'tool-use-id', field: 'tool_use_id', max_length: 120 },
    { tag: 'output-file', field: 'output_file', max_length: 500 },
    { tag: 'status', field: 'status', max_length: 40 },
    { tag: 'summary', field: 'summary', max_length: 300 },
    { tag: 'result', field: 'result', max_length: 1500, required: false },
    { tag: 'usage', field: 'usage', max_length: 0, required: false },
  ],
  task_notification_monitor: [
    { tag: 'task-id', field: 'task_id', max_length: 120 },
    { tag: 'summary', field: 'summary', max_length: 300 },
    { tag: 'event', field: 'event', max_length: 1500 },
  ],
  task_usage: [
    { tag: 'total_tokens', field: 'total_tokens', max_length: 40 },
    { tag: 'tool_uses', field: 'tool_uses', max_length: 40 },
    { tag: 'duration_ms', field: 'duration_ms', max_length: 40 },
  ],
};
function normalizeStructuredField(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function truncateStructuredField(value, maxLength) {
  if (typeof value !== 'string') return '';
  if (!maxLength || maxLength < 0 || value.length <= maxLength) return value;
  return value.slice(0, maxLength);
}

function parseStructuredWrapper(content) {
  const trimmed = typeof content === 'string' ? content.trim() : '';
  if (!trimmed) return null;
  const match = trimmed.match(STRUCTURED_WRAPPER_RE);
  if (!match) return null;
  return { tag: match[1], body: match[2] };
}

function parseStructuredFields(body, fieldDescriptors) {
  if (!body || !Array.isArray(fieldDescriptors) || fieldDescriptors.length === 0) return null;

  const fields = {};
  const fieldsByTag = new Map(fieldDescriptors.map(function(def) {
    return [def.tag || def.field, def];
  }));
  // Clone the global regex so each parse starts with a clean lastIndex.
  const pattern = new RegExp(STRUCTURED_FIELD_RE.source, STRUCTURED_FIELD_RE.flags);
  let cursor = 0;
  let match;

  while ((match = pattern.exec(body))) {
    if (body.slice(cursor, match.index).trim()) return null;

    const tag = match[1];
    const def = fieldsByTag.get(tag);
    if (!def || fields[def.field] !== undefined) return null;

    const value = normalizeStructuredField(match[2]);
    if (!value && def.required !== false) return null;
    fields[def.field] = value;
    cursor = match.index + match[0].length;
  }

  if (body.slice(cursor).trim()) return null;

  for (const def of fieldDescriptors) {
    if (def.required === false) continue;
    if (!fields[def.field]) return null;
  }

  return fields;
}

function applyStructuredFieldThresholds(fields, fieldDescriptors) {
  const result = {};
  for (const def of fieldDescriptors) {
    result[def.field] = truncateStructuredField(fields[def.field], def.max_length || 0);
  }
  return result;
}

function parseStructuredSingleTag(content, tag, fieldName, maxLength) {
  const wrapped = parseStructuredWrapper(content);
  if (!wrapped || wrapped.tag !== tag) return null;
  const value = normalizeStructuredField(wrapped.body);
  if (!value) return null;
  const fields = {};
  fields[fieldName] = truncateStructuredField(value, maxLength || 0);
  return fields;
}
function parseCodexStructuredMessage(content) {
  const wrapped = parseStructuredWrapper(content);
  if (!wrapped) return null;

  const fieldDescriptors = CODEX_STRUCTURED_MESSAGE_FIELDS[wrapped.tag];
  if (!fieldDescriptors) return null;

  const fields = parseStructuredFields(wrapped.body, fieldDescriptors);
  if (!fields) return null;

  return {
    agent: 'codex',
    kind: wrapped.tag,
    fields: applyStructuredFieldThresholds(fields, fieldDescriptors),
  };
}

function isFilteredClaudeStructuredMessage(content) {
  const wrapped = parseStructuredWrapper(content);
  return !!(wrapped && FILTERED_CLAUDE_STRUCTURED_TAGS.has(wrapped.tag));
}

function parseClaudeTaskNotification(content) {
  const wrapped = parseStructuredWrapper(content);
  if (!wrapped || wrapped.tag !== 'task-notification') return null;

  let fieldDescriptors = CLAUDE_STRUCTURED_MESSAGE_FIELDS.task_notification;
  let fields = parseStructuredFields(wrapped.body, fieldDescriptors);
  if (!fields) {
    fieldDescriptors = CLAUDE_STRUCTURED_MESSAGE_FIELDS.task_notification_monitor;
    fields = parseStructuredFields(wrapped.body, fieldDescriptors);
  }
  if (!fields) return null;

  const parsedFields = applyStructuredFieldThresholds(fields, fieldDescriptors);
  if (parsedFields.usage) {
    const usageFields = parseStructuredFields(parsedFields.usage, CLAUDE_STRUCTURED_MESSAGE_FIELDS.task_usage);
    parsedFields.usage = usageFields
      ? applyStructuredFieldThresholds(usageFields, CLAUDE_STRUCTURED_MESSAGE_FIELDS.task_usage)
      : null;
  }

  return {
    agent: 'claude',
    kind: 'task_notification',
    fields: parsedFields,
  };
}

function parseClaudeStructuredMessage(entry, content) {
  if (!content) return null;

  const slashCommandFields = parseStructuredFields(content, CLAUDE_STRUCTURED_MESSAGE_FIELDS.slash_command);
  if (slashCommandFields) {
    return {
      agent: 'claude',
      kind: 'slash_command',
      fields: applyStructuredFieldThresholds(slashCommandFields, CLAUDE_STRUCTURED_MESSAGE_FIELDS.slash_command),
    };
  }

  const bashInputFields = parseStructuredSingleTag(content, 'bash-input', 'input', 0);
  if (bashInputFields) {
    return { agent: 'claude', kind: 'bash_input', fields: bashInputFields };
  }

  const bashResultFields = parseStructuredFields(content, CLAUDE_STRUCTURED_MESSAGE_FIELDS.bash_result);
  if (bashResultFields) {
    return {
      agent: 'claude',
      kind: 'bash_result',
      fields: applyStructuredFieldThresholds(bashResultFields, CLAUDE_STRUCTURED_MESSAGE_FIELDS.bash_result),
    };
  }

  const localCommandStdoutFields = parseStructuredSingleTag(content, 'local-command-stdout', 'output', 1500);
  if (localCommandStdoutFields) {
    return { agent: 'claude', kind: 'local_command_stdout', fields: localCommandStdoutFields };
  }

  return parseClaudeTaskNotification(content);
}

function parseStructuredMessage(agent, role, content, entry) {
  if (!content) return null;
  if (agent === 'codex') return parseCodexStructuredMessage(content);
  if (agent === 'claude' && (role === 'user' || role === 'queue')) {
    return parseClaudeStructuredMessage(entry, content);
  }
  return null;
}

// Extract MCP/Skill tool_use blocks from a Claude assistant message content array.
// Returns deduplicated array of { type, server, tool } or { type, skill }.
function extractTools(contentBlocks) {
  if (!Array.isArray(contentBlocks)) return [];
  const tools = [];
  const seen = new Set();
  for (const block of contentBlocks) {
    if (!block || block.type !== 'tool_use') continue;
    const name = block.name || '';
    if (name.startsWith('mcp__')) {
      const parts = name.split('__');
      if (parts.length >= 3) {
        const tool = parts.slice(2).join('__');
        const key = 'mcp:' + parts[1] + ':' + tool;
        if (!seen.has(key)) {
          seen.add(key);
          tools.push({ type: 'mcp', server: parts[1], tool: tool });
        }
      }
    } else if (name === 'Skill') {
      const skillRaw = (block.input || {}).skill;
      if (skillRaw) {
        // Use plugin name only (e.g. "superpowers:writing-plans" -> "superpowers")
        const skill = skillRaw.includes(':') ? skillRaw.split(':')[0] : skillRaw;
        const key = 'skill:' + skill;
        if (!seen.has(key)) {
          seen.add(key);
          tools.push({ type: 'skill', skill: skill });
        }
      }
    }
  }
  return tools;
}

function getSessionPreview(sessionId, project, limit) {
  limit = limit || 10;
  const found = findSessionFile(sessionId, project);
  if (!found) return [];

  // Cursor
  if (found.format === 'cursor') {
    var detail = loadCursorDetail(sessionId);
    return detail.messages.slice(0, limit).map(function(m) {
      return { role: m.role, content: m.content.slice(0, 300) };
    });
  }

  if (found.format === 'qwen') {
    const detail = loadQwenDetail(sessionId, found.file, { maxMessages: limit });
    return detail.messages.map(function(m) {
      return { role: m.role, content: m.content.slice(0, 300) };
    });
  }

  if (found.format === 'pi') {
    const detail = loadPiDetail(sessionId, found.file, { maxMessages: limit });
    return detail.messages.map(function(m) {
      return { role: m.role, content: m.content.slice(0, 300) };
    });
  }

  // Kiro: use loadKiroDetail and slice
  if (found.format === 'kiro') {
    var detail = loadKiroDetail(sessionId);
    return detail.messages.slice(0, limit).map(function(m) {
      return { role: m.role, content: m.content.slice(0, 300) };
    });
  }
  if (found.format === 'kiro-cli') {
    var detail = loadKiroCliDetail(sessionId);
    return detail.messages.slice(0, limit).map(function(m) {
      return { role: m.role, content: m.content.slice(0, 300) };
    });
  }

  // OpenCode: use loadOpenCodeDetail and slice
  if (found.format === 'opencode') {
    const detail = loadOpenCodeDetail(sessionId);
    return detail.messages.slice(0, limit).map(function(m) {
      return { role: m.role, content: m.content.slice(0, 300) };
    });
  }

  // Kilo: use loadKiloCliDetail and slice
  if (found.format === 'kilo') {
    var detail = loadKiloCliDetail(sessionId);
    return detail.messages.slice(0, limit).map(function(m) {
      return { role: m.role, content: m.content.slice(0, 300) };
    });
  }

  if (found.format === 'qwen') {
    const detail = loadQwenDetail(sessionId, found.file);
    const messages = (detail.messages || []).map(function(m) {
      const ms = m.timestamp ? new Date(m.timestamp).getTime() : 0;
      return {
        role: m.role,
        content: (m.content || '').slice(0, 3000),
        timestamp: m.timestamp || '',
        ms: ms,
      };
    });

    const startMs = messages.length > 0 ? messages[0].ms : 0;
    const endMs = messages.length > 0 ? messages[messages.length - 1].ms : 0;
    return {
      messages,
      startMs,
      endMs,
      duration: endMs - startMs,
    };
  }

  const messages = [];
  const lines = readLines(found.file);

  for (const line of lines) {
    if (messages.length >= limit) break;
    try {
      const entry = JSON.parse(line);

      if (found.format === 'claude') {
        // Claude: {type: "user"|"assistant", message: {content: ...}}
        if (entry.type === 'user' || entry.type === 'assistant') {
          const content = extractContent((entry.message || {}).content);
          if (content) {
            messages.push({ role: entry.type, content: content.slice(0, 300) });
          }
        }
      } else {
        // Codex: {type: "response_item", payload: {role: "user"|"assistant", content: [...]}}
        if (entry.type === 'response_item' && entry.payload) {
          const role = entry.payload.role;
          if (role === 'user' || role === 'assistant') {
            const content = extractContent(entry.payload.content);
            // Skip system-like messages
            if (content && !isSystemMessage(content)) {
              messages.push({ role: role, content: content.slice(0, 300) });
            }
          }
        }
      }
    } catch {}
  }

  return messages;
}

// ── Full-text search index ─────────────────────────────────
//
// Built once on first search, then cached in memory.
// Each entry: { sessionId, texts: [{role, content}] }
// Total text is kept lowercase for fast substring matching.

let searchIndex = null;
let searchIndexBuiltAt = 0;
const INDEX_TTL = 60000; // rebuild every 60s

const SEARCH_SNIPPET_LEN = 500;

// Formats whose messages come from a bespoke loader rather than the generic
// JSONL reader. Each entry takes (sessionId, file) — loaders that don't need
// the file simply ignore it — and returns `{ messages: [{role, content}] }`.
// A lookup table instead of six near-identical if/else branches: the branches
// differed only by loader name, so a fix to one (snippet length, the
// isSystemMessage filter) silently missed the other five.
const SEARCH_DETAIL_LOADERS = {
  qwen:           (id, file) => loadQwenDetail(id, file),
  kilo:           (id)       => loadKiloCliDetail(id),
  opencode:       (id)       => loadOpenCodeDetail(id),
  kiro:           (id)       => loadKiroDetail(id),
  'kiro-cli':     (id)       => loadKiroCliDetail(id),
  cursor:         (id)       => loadCursorDetail(id),
  pi:             (id, file) => loadPiDetail(id, file),
  // Copilot Chat (VS Code JSON) and Copilot CLI need their own loaders; the
  // generic JSONL branch would mis-parse them and index nothing.
  copilot:        (id)       => loadCopilotCliDetail(id),
  'copilot-chat': (id)       => loadCopilotDetail(id),
};

// Indexable {role, content} pairs from a loader's messages: drop empties and
// system noise, cap each message at SEARCH_SNIPPET_LEN. (isSystemMessage only
// tests short prefixes/exact strings, so filtering before or after the slice
// is equivalent — the pre-refactor qwen branch did it in the other order.)
function _searchTextsFromMessages(messages) {
  const texts = [];
  for (const msg of (messages || [])) {
    if (msg.content && !isSystemMessage(msg.content)) {
      texts.push({ role: msg.role, content: msg.content.slice(0, SEARCH_SNIPPET_LEN) });
    }
  }
  return texts;
}

// One JSONL line → an indexable {role, content} pair, or null. Shared by the
// sync and streaming readers so the two can't drift.
function _searchTextFromJsonlLine(line, format) {
  try {
    const entry = JSON.parse(line);
    let role, content;

    if (format === 'claude') {
      if (entry.type !== 'user' && entry.type !== 'assistant') return null;
      role = entry.type;
      content = extractContent((entry.message || {}).content);
    } else {
      if (entry.type !== 'response_item' || !entry.payload) return null;
      role = entry.payload.role;
      if (role !== 'user' && role !== 'assistant') return null;
      content = extractContent(entry.payload.content);
    }

    if (content && !isSystemMessage(content)) {
      return { role, content: content.slice(0, SEARCH_SNIPPET_LEN) };
    }
  } catch {}
  return null;
}

// Indexable pairs straight from a raw JSONL file (claude / codex formats).
function _searchTextsFromJsonl(file, format) {
  const texts = [];
  for (const line of readLines(file)) {
    const t = _searchTextFromJsonlLine(line, format);
    if (t) texts.push(t);
  }
  return texts;
}

// Above which a JSONL session is read as a stream instead of slurped whole.
// Chunking the index *per session* still leaves one stall as long as the
// biggest single session takes: real histories have a heavy tail (a median
// session is ~0.1MB but codex transcripts run to tens of MB), and slurping one
// of those via readLines — whole file into a string, split, filter — blocks
// for seconds no matter how small the outer chunk is.
const SEARCH_STREAM_THRESHOLD = 4 * 1024 * 1024;

// Same as _searchTextsFromJsonl but reads line-by-line off a stream and yields
// to the event loop periodically, so indexing one huge transcript can't freeze
// the terminal WebSocket. Nothing is truncated — this is purely about *when*
// the work happens, so search results are identical either way.
async function _searchTextsFromJsonlStreaming(file, format) {
  const readline = require('readline');
  const texts = [];
  let sinceYield = 0;
  const rl = readline.createInterface({
    input: fs.createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  try {
    for await (const raw of rl) {
      const line = raw.replace(/\r$/, '');
      if (!line) continue;
      const t = _searchTextFromJsonlLine(line, format);
      if (t) texts.push(t);
      if (++sinceYield >= 2000) {
        sinceYield = 0;
        await new Promise(r => setImmediate(r));
      }
    }
  } finally {
    rl.close();
  }
  return texts;
}

// One session's index entry, or null when it has nothing searchable. Async so
// an oversized JSONL transcript can be streamed with yields rather than
// slurped in one blocking read.
async function _indexSession(s) {
  try {
    // Inside the try: findSessionFile walks agent dirs with readdirSync and
    // can throw; one unreadable dir must skip a session, not fail the build.
    const found = findSessionFile(s.id, s.project);
    if (!found) return null;
    const loader = SEARCH_DETAIL_LOADERS[found.format];
    let texts;
    if (loader) {
      texts = _searchTextsFromMessages(loader(s.id, found.file).messages);
    } else if (_fileSize(found.file) > SEARCH_STREAM_THRESHOLD) {
      texts = await _searchTextsFromJsonlStreaming(found.file, found.format);
    } else {
      texts = _searchTextsFromJsonl(found.file, found.format);
    }
    if (texts.length === 0) return null;
    // Pre-compute lowercase full text for fast matching
    return { sessionId: s.id, texts, fullText: texts.map(t => t.content).join(' ').toLowerCase() };
  } catch {
    return null;
  }
}

function _fileSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

// Build the index in small chunks, yielding to the event loop between them.
//
// Each session here means a findSessionFile() lookup plus a full detail
// load (sync fs reads + JSON.parse per line). Doing all of them in one
// synchronous tick froze the loop for seconds on a large history — stalling
// every other request AND the terminal WebSocket data pump. Same chunk+yield
// shape as _scheduleAnalyticsRecompute, for the same reason.
async function buildSearchIndex(sessions) {
  const startMs = Date.now();
  const index = [];
  // Small chunk on purpose: each item is a whole detail load, an order of
  // magnitude heavier than the computeSessionCost calls the analytics job
  // batches 80-at-a-time. Oversized JSONL sessions additionally yield from
  // *inside* _indexSession (see SEARCH_STREAM_THRESHOLD).
  const CHUNK = 8;

  for (let i = 0; i < sessions.length; i += CHUNK) {
    const chunk = sessions.slice(i, i + CHUNK);
    for (const s of chunk) {
      if (!s.has_detail) continue;
      const entry = await _indexSession(s);
      if (entry) index.push(entry);
    }
    // Yield so terminal output and other API calls stay responsive.
    await new Promise(r => setImmediate(r));
  }

  const elapsed = Date.now() - startMs;
  console.log(`  \x1b[2mSearch index: ${index.length} sessions, ${elapsed}ms\x1b[0m`);
  return index;
}

// In-flight build, so a burst of searches during a rebuild shares one job
// instead of queueing N duplicate full-history scans.
let _searchIndexBuilding = null;

function _rebuildSearchIndex(sessions) {
  if (_searchIndexBuilding) return _searchIndexBuilding;
  _searchIndexBuilding = buildSearchIndex(sessions)
    .then(index => {
      searchIndex = index;
      searchIndexBuiltAt = Date.now();
      return index;
    })
    .finally(() => { _searchIndexBuilding = null; });
  return _searchIndexBuilding;
}

// Stale-while-revalidate, mirroring getCostAnalytics: a >60s-old index is
// still overwhelmingly accurate for search, so serve it instantly and refresh
// in the background. Only the very first build (nothing cached yet) awaits —
// and even that now yields between chunks rather than blocking outright.
async function getSearchIndex(sessions) {
  if (!searchIndex) return await _rebuildSearchIndex(sessions);
  if ((Date.now() - searchIndexBuiltAt) > INDEX_TTL) {
    // Fire-and-forget: an unhandled rejection here would kill the process
    // (Node 15+). Keep serving the stale index; the next search retries.
    _rebuildSearchIndex(sessions).catch(e => {
      console.error('  Search index rebuild failed:', e && e.message);
    });
  }
  return searchIndex;
}

async function searchFullText(query, sessions) {
  if (!query || query.length < 2) return [];
  const q = query.toLowerCase();
  const index = await getSearchIndex(sessions);
  const results = [];

  for (const entry of index) {
    if (entry.fullText.indexOf(q) === -1) continue;

    // Find matching messages with snippets
    const matches = [];
    for (const t of entry.texts) {
      if (matches.length >= 3) break;
      const idx = t.content.toLowerCase().indexOf(q);
      if (idx >= 0) {
        const start = Math.max(0, idx - 50);
        const end = Math.min(t.content.length, idx + q.length + 50);
        matches.push({
          role: t.role,
          snippet: (start > 0 ? '...' : '') + t.content.slice(start, end) + (end < t.content.length ? '...' : ''),
        });
      }
    }

    if (matches.length > 0) {
      results.push({ sessionId: entry.sessionId, matches });
    }
  }

  return results;
}

// ── Exports ────────────────────────────────────────────────

// ── Session replay data (with timestamps) ─────────────────

function getSessionReplay(sessionId, project) {
  const found = findSessionFile(sessionId, project);
  if (!found) return { messages: [], duration: 0 };

  const messages = [];

  if (found.format === 'kilo' || found.format === 'opencode') {
    const detail = found.format === 'kilo' ? loadKiloCliDetail(sessionId) : loadOpenCodeDetail(sessionId);
    const dbPath = found.format === 'kilo' ? KILO_DB : OPENCODE_DB;
    let timestamps = {};
    try {
      const tsRows = execFileSync('sqlite3', [
        dbPath,
        `SELECT id, time_created FROM message WHERE session_id = '${sessionId.replace(/'/g, "''")}' ORDER BY time_created`
      ], { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
      if (tsRows) {
        for (const row of tsRows.split('\n')) {
          const sepIdx = row.indexOf('|');
          if (sepIdx < 0) continue;
          const msgId = row.slice(0, sepIdx);
          timestamps[msgId] = parseInt(row.slice(sepIdx + 1)) || 0;
        }
      }
    } catch {}
    for (const msg of detail.messages) {
      if (msg.content && !isSystemMessage(msg.content)) {
        const ts = msg._dbId ? (timestamps[msg._dbId] || 0) : 0;
        messages.push({
          role: msg.role,
          content: msg.content.slice(0, 3000),
          timestamp: ts,
          ms: ts,
        });
      }
    }
  } else if (found.format === 'kiro') {
    const detail = loadKiroDetail(sessionId);
    for (const msg of detail.messages) {
      if (msg.content && !isSystemMessage(msg.content)) {
        messages.push({
          role: msg.role,
          content: msg.content.slice(0, 3000),
          timestamp: 0,
          ms: 0,
        });
      }
    }
  } else if (found.format === 'kiro-cli') {
    const detail = loadKiroCliDetail(sessionId);
    for (const msg of detail.messages) {
      if (msg.content && !isSystemMessage(msg.content)) {
        messages.push({
          role: msg.role,
          content: msg.content.slice(0, 3000),
          timestamp: 0,
          ms: 0,
        });
      }
    }
  } else if (found.format === 'cursor') {
    const detail = loadCursorDetail(sessionId);
    for (const msg of detail.messages) {
      if (msg.content && !isSystemMessage(msg.content)) {
        messages.push({
          role: msg.role,
          content: msg.content.slice(0, 3000),
          timestamp: 0,
          ms: 0,
        });
      }
    }
  } else if (found.format === 'pi') {
    const detail = loadPiDetail(sessionId, found.file);
    for (const msg of detail.messages) {
      if (msg.content && !isSystemMessage(msg.content)) {
        const ms = msg.timestamp ? new Date(msg.timestamp).getTime() : 0;
        messages.push({
          role: msg.role,
          content: msg.content.slice(0, 3000),
          timestamp: msg.timestamp || '',
          ms: Number.isFinite(ms) ? ms : 0,
        });
      }
    }
  } else {
    const lines = readLines(found.file);

    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        let role, content, ts;

        if (found.format === 'claude') {
          if (entry.type !== 'user' && entry.type !== 'assistant') continue;
          role = entry.type;
          content = extractContent((entry.message || {}).content);
          ts = entry.timestamp || '';
        } else {
          if (entry.type !== 'response_item' || !entry.payload) continue;
          role = entry.payload.role;
          if (role !== 'user' && role !== 'assistant') continue;
          content = extractContent(entry.payload.content);
          ts = entry.timestamp || '';
        }

        if (!content || isSystemMessage(content)) continue;

        messages.push({
          role,
          content: content.slice(0, 3000),
          timestamp: ts,
          ms: ts ? new Date(ts).getTime() : 0,
        });
      } catch {}
    }
  }

  // Calculate duration
  const startMs = messages.length > 0 ? messages[0].ms : 0;
  const endMs = messages.length > 0 ? messages[messages.length - 1].ms : 0;

  return {
    messages,
    startMs,
    endMs,
    duration: endMs - startMs,
  };
}

const CONTEXT_WINDOW = 200_000; // Claude's max context window (tokens)

// ── Pricing per model (per token, April 2026) ─────────────

const MODEL_PRICING = {
  'claude-opus-4-6':   { input: 5.00 / 1e6, output: 25.00 / 1e6, cache_read: 0.50 / 1e6, cache_create: 6.25 / 1e6 },
  'claude-opus-4-5':   { input: 5.00 / 1e6, output: 25.00 / 1e6, cache_read: 0.50 / 1e6, cache_create: 6.25 / 1e6 },
  'claude-sonnet-4-6': { input: 3.00 / 1e6, output: 15.00 / 1e6, cache_read: 0.30 / 1e6, cache_create: 3.75 / 1e6 },
  'claude-sonnet-4-5': { input: 3.00 / 1e6, output: 15.00 / 1e6, cache_read: 0.30 / 1e6, cache_create: 3.75 / 1e6 },
  'claude-haiku-4-5':  { input: 1.00 / 1e6, output: 5.00 / 1e6,  cache_read: 0.10 / 1e6, cache_create: 1.25 / 1e6 },
  'codex-mini-latest': { input: 1.50 / 1e6, output: 6.00 / 1e6,  cache_read: 0.375 / 1e6, cache_create: 1.875 / 1e6 },
  'gpt-5':             { input: 1.25 / 1e6, output: 10.00 / 1e6, cache_read: 0.625 / 1e6, cache_create: 1.25 / 1e6 },
};

function findModelPricing(model) {
  if (!model) return null;
  for (const key in MODEL_PRICING) {
    if (model.includes(key) || model.startsWith(key)) return MODEL_PRICING[key];
  }
  // Fallback: try partial match
  if (model.includes('opus')) return MODEL_PRICING['claude-opus-4-6'];
  if (model.includes('haiku')) return MODEL_PRICING['claude-haiku-4-5'];
  if (model.includes('sonnet')) return MODEL_PRICING['claude-sonnet-4-6'];
  if (model.includes('codex')) return MODEL_PRICING['codex-mini-latest'];
  return null;
}

function getModelPricing(model) {
  return findModelPricing(model) || MODEL_PRICING['claude-sonnet-4-6'];
}

// ── Compute real cost from session file token usage ────────

// Disk cache for computed session costs
const COST_CACHE_FILE = path.join(os.tmpdir(), 'codbash-cost-cache.json');
let _costDiskCache = null;

function _loadCostDiskCache() {
  if (_costDiskCache) return;
  try {
    if (fs.existsSync(COST_CACHE_FILE)) {
      _costDiskCache = JSON.parse(fs.readFileSync(COST_CACHE_FILE, 'utf8'));
    }
  } catch {}
  if (!_costDiskCache) _costDiskCache = {};
}

function _saveCostDiskCache() {
  if (!_costDiskCache) return;
  try {
    atomicWriteJson(COST_CACHE_FILE, _costDiskCache);
  } catch {}
}

const EMPTY_COST = {
  cost: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreateTokens: 0,
  contextPctSum: 0,
  contextTurnCount: 0,
  model: '',
  estimated: false,
  unavailable: false,
};

// In-memory cost cache (reset when sessions cache resets)
const _costMemCache = {};

function computeSessionCost(sessionId, project) {
  const found = findSessionFile(sessionId, project);
  if (!found) { _costMemCache[sessionId] = EMPTY_COST; return EMPTY_COST; }

  // Skip formats that never have cost data
  if (found.format === 'cursor' || found.format === 'kiro' || found.format === 'copilot-chat') { _costMemCache[sessionId] = EMPTY_COST; return EMPTY_COST; }

  // Check disk cache (keyed by file path + mtime + size for JSONL, sessionId for SQLite)
  _loadCostDiskCache();
  let cacheKey = '';
  if (found.format === 'opencode') {
    cacheKey = 'opencode:' + sessionId;
  } else if (found.format === 'kilo') {
    cacheKey = 'kilo:' + sessionId;
  } else if (found.file) {
    // Use file stat lookup (reuse from parsed cache index if available)
    const cached = _fileCacheKeyIndex[found.file];
    if (cached) {
      cacheKey = cached;
    } else {
      try {
        const stat = fs.statSync(found.file);
        cacheKey = found.file + '|' + stat.mtimeMs + '|' + stat.size;
        _fileCacheKeyIndex[found.file] = cacheKey;
      } catch {}
    }
  }
  // In-memory fast layer, keyed by the SAME fingerprint as the disk cache
  // (file+mtime+size) — NOT by sessionId — so a still-growing session's cost is
  // recomputed on change instead of frozen at its first read.
  const memKey = cacheKey || ('sid:' + sessionId);
  if (_costMemCache[memKey] !== undefined) return _costMemCache[memKey];
  if (cacheKey && _costDiskCache[cacheKey]) return _costDiskCache[cacheKey];

  let totalCost = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheCreate = 0;
  let contextPctSum = 0;
  let contextTurnCount = 0;
  let model = '';
  let estimated = false;
  let unavailable = false;

  // OpenCode: query SQLite directly for token data
  if (found.format === 'opencode') {
    const safeId = /^[a-zA-Z0-9_-]+$/.test(found.sessionId) ? found.sessionId : '';
    if (!safeId) {
      return {
        cost: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        contextPctSum: 0,
        contextTurnCount: 0,
        model: '',
        estimated: false,
        unavailable: false,
      };
    }
    try {
      const rows = execFileSync('sqlite3', [
        OPENCODE_DB,
        `SELECT data FROM message WHERE session_id = '${safeId}' AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created`
      ], { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
      if (rows) {
        for (const row of rows.split('\n')) {
          try {
            const msgData = JSON.parse(row);
            const t = msgData.tokens || {};
            if (!model && msgData.modelID) model = msgData.modelID;
            const inp = t.input || 0;
            const out = (t.output || 0) + (t.reasoning || 0);
            const cacheRead = (t.cache && t.cache.read) || 0;
            const cacheCreate = (t.cache && t.cache.write) || 0;
            if (inp === 0 && out === 0) continue;

            const pricing = getModelPricing(msgData.modelID || model);
            totalInput += inp;
            totalOutput += out;
            totalCacheRead += cacheRead;
            totalCacheCreate += cacheCreate;
            totalCost += inp * pricing.input
                       + cacheCreate * pricing.cache_create
                       + cacheRead * pricing.cache_read
                       + out * pricing.output;

            const contextThisTurn = inp + cacheCreate + cacheRead;
            if (contextThisTurn > 0) {
              contextPctSum += (contextThisTurn / CONTEXT_WINDOW) * 100;
              contextTurnCount++;
            }
          } catch {}
        }
      }
    } catch {}
    return { cost: totalCost, inputTokens: totalInput, outputTokens: totalOutput, cacheReadTokens: totalCacheRead, cacheCreateTokens: totalCacheCreate, contextPctSum, contextTurnCount, model };
  }

  // Kilo CLI: query SQLite directly for token data
  if (found.format === 'kilo') {
    const safeId = /^[a-zA-Z0-9_-]+$/.test(found.sessionId) ? found.sessionId : '';
    if (!safeId) return { cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, contextPctSum: 0, contextTurnCount: 0, model: '' };
    try {
      const rows = execFileSync('sqlite3', [
        KILO_DB,
        `SELECT data FROM message WHERE session_id = '${safeId}' AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created`
      ], { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
      if (rows) {
        for (const row of rows.split('\n')) {
          try {
            const msgData = JSON.parse(row);
            const t = msgData.tokens || {};
            if (!model && msgData.modelID) model = msgData.modelID;
            const inp = t.input || 0;
            const out = (t.output || 0) + (t.reasoning || 0);
            const cacheRead = (t.cache && t.cache.read) || 0;
            const cacheCreate = (t.cache && t.cache.write) || 0;
            if (inp === 0 && out === 0) continue;

            const pricing = getModelPricing(msgData.modelID || model);
            totalInput += inp;
            totalOutput += out;
            totalCacheRead += cacheRead;
            totalCacheCreate += cacheCreate;
            totalCost += inp * pricing.input
                       + cacheCreate * pricing.cache_create
                       + cacheRead * pricing.cache_read
                       + out * pricing.output;

            const contextThisTurn = inp + cacheCreate + cacheRead;
            if (contextThisTurn > 0) {
              contextPctSum += (contextThisTurn / CONTEXT_WINDOW) * 100;
              contextTurnCount++;
            }
          } catch {}
        }
      }
    } catch {}
    return {
      cost: totalCost,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      cacheReadTokens: totalCacheRead,
      cacheCreateTokens: totalCacheCreate,
      contextPctSum,
      contextTurnCount,
      model,
      estimated: false,
      unavailable: false,
    };
  }

  if (found.format === 'qwen') {
    try {
      const lines = readLines(found.file);
      for (const line of lines) {
        try {
          const entry = JSON.parse(line);
          if (entry.type !== 'assistant') continue;

          if (!model && typeof entry.model === 'string') model = entry.model;
          const usage = normalizeQwenUsage(entry.usageMetadata);
          if (!usage) continue;

          totalInput += usage.inputTokens;
          totalOutput += usage.outputTokens;
          totalCacheRead += usage.cacheReadTokens;
          totalCacheCreate += usage.cacheCreateTokens;

          const pricing = findModelPricing(entry.model || model || '');
          if (pricing) {
            totalCost += usage.inputTokens * pricing.input
                       + usage.cacheCreateTokens * pricing.cache_create
                       + usage.cacheReadTokens * pricing.cache_read
                       + usage.outputTokens * pricing.output;
          } else if (usage.totalTokens > 0) {
            unavailable = true;
          }

          const contextThisTurn = usage.inputTokens + usage.cacheCreateTokens + usage.cacheReadTokens;
          if (contextThisTurn > 0) {
            contextPctSum += (contextThisTurn / (entry.contextWindowSize || 1000000)) * 100;
            contextTurnCount++;
          }
        } catch {}
      }
    } catch {}

    return {
      cost: totalCost,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      cacheReadTokens: totalCacheRead,
      cacheCreateTokens: totalCacheCreate,
      contextPctSum,
      contextTurnCount,
      model,
      estimated: false,
      unavailable,
    };
  }

  if (found.format === 'pi') {
    try {
      const lines = readLines(found.file);
      for (let i = 1; i < lines.length; i++) {
        try {
          const entry = JSON.parse(lines[i]);
          if (entry.type !== 'message') continue;
          const msg = entry.message || {};
          const role = msg.role || entry.role;
          if (role !== 'assistant') continue;
          if (!model && typeof msg.model === 'string') model = msg.model;
          if (!model && typeof entry.model === 'string') model = entry.model;

          const usage = normalizePiUsage(msg.usage || entry.usage);
          if (!usage) continue;
          totalInput += usage.inputTokens;
          totalOutput += usage.outputTokens;
          totalCacheRead += usage.cacheReadTokens;
          totalCacheCreate += usage.cacheCreateTokens;

          if (usage.cost !== null) {
            totalCost += usage.cost;
          } else {
            const pricing = findModelPricing(msg.model || entry.model || model || '');
            if (pricing) {
              totalCost += usage.inputTokens * pricing.input
                       + usage.cacheCreateTokens * pricing.cache_create
                       + usage.cacheReadTokens * pricing.cache_read
                       + usage.outputTokens * pricing.output;
            } else if (usage.totalTokens > 0) {
              unavailable = true;
            }
          }

          const contextThisTurn = usage.inputTokens + usage.cacheCreateTokens + usage.cacheReadTokens;
          if (contextThisTurn > 0) {
            contextPctSum += (contextThisTurn / CONTEXT_WINDOW) * 100;
            contextTurnCount++;
          }
        } catch {}
      }
    } catch {}

    const result = {
      cost: totalCost,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      cacheReadTokens: totalCacheRead,
      cacheCreateTokens: totalCacheCreate,
      contextPctSum,
      contextTurnCount,
      model,
      estimated: false,
      unavailable,
    };
    if (cacheKey) _costDiskCache[cacheKey] = result;
    _costMemCache[memKey] = result;
    return result;
  }

  try {
    const lines = readLines(found.file);
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (found.format === 'claude' && entry.type === 'assistant') {
          const msg = entry.message || {};
          if (!model && msg.model) model = msg.model;
          const u = msg.usage;
          if (!u) continue;

          const pricing = getModelPricing(msg.model || model);
          const inp = u.input_tokens || 0;
          const cacheCreate = u.cache_creation_input_tokens || 0;
          const cacheRead = u.cache_read_input_tokens || 0;
          const out = u.output_tokens || 0;

          totalInput += inp;
          totalOutput += out;
          totalCacheRead += cacheRead;
          totalCacheCreate += cacheCreate;
          totalCost += inp * pricing.input
                     + cacheCreate * pricing.cache_create
                     + cacheRead * pricing.cache_read
                     + out * pricing.output;

          // Track per-turn context window usage (average, not peak)
          const contextThisTurn = inp + cacheCreate + cacheRead;
          if (contextThisTurn > 0) {
            contextPctSum += (contextThisTurn / CONTEXT_WINDOW) * 100;
            contextTurnCount++;
          }
        }
        // Codex: estimate from file size (no token usage in session files)
      } catch {}
    }
  } catch {}

  // Fallback for Codex or sessions without usage data
  if (totalCost === 0 && found.format === 'codex') {
    try {
      const size = fs.statSync(found.file).size;
      const tokens = size / 4;
      const pricing = MODEL_PRICING['codex-mini-latest'];
      totalInput = Math.round(tokens * 0.3);
      totalOutput = Math.round(tokens * 0.7);
      totalCost = totalInput * pricing.input + totalOutput * pricing.output;
      estimated = true;
    } catch {}
  }

  const result = {
    cost: totalCost,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    cacheReadTokens: totalCacheRead,
    cacheCreateTokens: totalCacheCreate,
    contextPctSum,
    contextTurnCount,
    model,
    estimated,
    unavailable,
  };
  if (cacheKey) _costDiskCache[cacheKey] = result;
  _costMemCache[memKey] = result;
  return result;
}

// ── Cost analytics ────────────────────────────────────────

// Analytics result cache — avoids recomputing 31k sessions every request
const ANALYTICS_CACHE_FILE = path.join(os.tmpdir(), 'codbash-analytics-cache.json');
let _analyticsCacheResult = null;
let _analyticsCacheKey = null;

function _analyticsKey(sessions) {
  // Key: session count + newest session mtime
  let newest = 0;
  for (const s of sessions) {
    if (s.last_ts > newest) newest = s.last_ts;
  }
  return sessions.length + ':' + newest;
}

// Background recompute guard: the key we're currently (re)computing off the
// request path, so overlapping Overview polls don't queue N duplicate 4s jobs.
let _analyticsRecomputeKey = null;

function _persistAnalytics(key, result) {
  try { fs.writeFileSync(ANALYTICS_CACHE_FILE, JSON.stringify({ _key: key, data: result })); } catch {}
}

// Recompute analytics off the request path and refresh the in-memory + disk
// cache when done. Deduped by key so a burst of stale hits schedules one job.
//
// The expensive part of a cold recompute is ~O(sessions) computeSessionCost()
// calls, each of which may read+parse a JSONL file. Running them all in one
// synchronous tick would freeze the event loop for seconds — stalling every
// other request AND the terminal WebSocket data pump. So we warm those caches
// in small chunks, yielding to the loop between chunks; the final aggregate is
// then cache-warm and returns in milliseconds.
function _scheduleAnalyticsRecompute(key, sessions) {
  if (_analyticsRecomputeKey === key) return;
  _analyticsRecomputeKey = key;
  const finish = () => { if (_analyticsRecomputeKey === key) _analyticsRecomputeKey = null; };
  (async () => {
    try {
      const CHUNK = 80;
      for (let i = 0; i < sessions.length; i += CHUNK) {
        const chunk = sessions.slice(i, i + CHUNK);
        for (const s of chunk) {
          // Skip formats that carry no token cost (cursor/kiro/copilot) — they
          // short-circuit in computeSessionCost anyway, but avoid the call.
          if (s.tool === 'cursor' || s.tool === 'kiro' || s.tool === 'copilot-chat') continue;
          try { computeSessionCost(s.id, s.project); } catch {}
        }
        // Yield so terminal output and other API calls stay responsive.
        await new Promise(r => setImmediate(r));
      }
      const result = _computeCostAnalytics(sessions); // caches warm → fast, sync
      _analyticsCacheResult = result;
      _analyticsCacheKey = key;
      _persistAnalytics(key, result);
    } catch {}
    finally { finish(); }
  })();
}

// Cost analytics with stale-while-revalidate. The cache key is
// count+newest-mtime, so it invalidates after ANY session activity — which,
// with ~1500 sessions, meant a ~4s synchronous recompute on nearly every cold
// start / Overview open. Instead we return the last known result INSTANTLY and
// refresh in the background (opts.allowStale, set by the unfiltered Overview
// path). Only the very first computation, when nothing is cached yet, blocks.
//
// Date-filtered requests (from/to → allowStale falsy) must be exact, so they
// compute synchronously and are kept out of the shared Overview cache to avoid
// a filtered snapshot briefly leaking onto the unfiltered Overview.
function getCostAnalytics(sessions, opts) {
  opts = opts || {};
  const key = _analyticsKey(sessions);

  // Exact in-memory hit → fresh.
  if (_analyticsCacheResult && _analyticsCacheKey === key) return _analyticsCacheResult;

  // Warm the in-memory cache from disk once (survives restarts).
  if (!_analyticsCacheResult) {
    try {
      if (fs.existsSync(ANALYTICS_CACHE_FILE)) {
        const cached = JSON.parse(fs.readFileSync(ANALYTICS_CACHE_FILE, 'utf8'));
        if (cached && cached.data) {
          _analyticsCacheResult = cached.data;
          _analyticsCacheKey = cached._key;
          if (cached._key === key) return cached.data;
        }
      }
    } catch {}
  }

  // Stale-while-revalidate for the unfiltered Overview/startup path: return the
  // previous result now, refresh in the background. Never blocks after the very
  // first ever computation.
  if (opts.allowStale && _analyticsCacheResult) {
    _scheduleAnalyticsRecompute(key, sessions);
    return _analyticsCacheResult;
  }

  // Cold path: first-ever computation, or an exact (date-filtered) request.
  const result = _computeCostAnalytics(sessions);

  // Only the unfiltered path owns the shared Overview cache.
  if (opts.allowStale) {
    _analyticsCacheResult = result;
    _analyticsCacheKey = key;
    _persistAnalytics(key, result);
  }

  return result;
}

function _computeCostAnalytics(sessions) {
  const byDay = {};
  const byProject = {};
  const byWeek = {};
  const byAgent = {};
  let totalCost = 0;
  let totalTokens = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheCreateTokens = 0;
  let globalContextPctSum = 0;
  let globalContextTurnCount = 0;
  let firstDate = null;
  let lastDate = null;
  let sessionsWithData = 0;
  const agentNoCostData = {};
  for (const s of sessions) {
    if (!byAgent[s.tool]) byAgent[s.tool] = { cost: 0, sessions: 0, tokens: 0, estimated: false, unavailable: false };
  }
  const sessionCosts = [];

  // Pre-compute OpenCode costs in one batch query (avoids O(n) execSync calls)
  const opencodeCostCache = {};
  const opencodeSessions = sessions.filter(s => s.tool === 'opencode');
  if (opencodeSessions.length > 0 && fs.existsSync(OPENCODE_DB)) {
    try {
      const batchRows = execFileSync('sqlite3', [
        OPENCODE_DB,
        `SELECT session_id, data FROM message WHERE json_extract(data, '$.role') = 'assistant' ORDER BY time_created`
      ], { encoding: 'utf8', timeout: 30000, windowsHide: true }).trim();
      if (batchRows) {
        for (const row of batchRows.split('\n')) {
          const sepIdx = row.indexOf('|');
          if (sepIdx < 0) continue;
          const sessId = row.slice(0, sepIdx);
          const jsonStr = row.slice(sepIdx + 1);
          try {
            const msgData = JSON.parse(jsonStr);
            const t = msgData.tokens || {};
            const inp = t.input || 0;
            const out = (t.output || 0) + (t.reasoning || 0);
            const cacheRead = (t.cache && t.cache.read) || 0;
            const cacheCreate = (t.cache && t.cache.write) || 0;
            if (inp === 0 && out === 0) continue;
            if (!opencodeCostCache[sessId]) opencodeCostCache[sessId] = { cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, contextPctSum: 0, contextTurnCount: 0, model: '' };
            const c = opencodeCostCache[sessId];
            if (!c.model && msgData.modelID) c.model = msgData.modelID;
            const pricing = getModelPricing(msgData.modelID || c.model);
            c.inputTokens += inp;
            c.outputTokens += out;
            c.cacheReadTokens += cacheRead;
            c.cacheCreateTokens += cacheCreate;
            c.cost += inp * pricing.input + cacheCreate * pricing.cache_create + cacheRead * pricing.cache_read + out * pricing.output;
            const ctx = inp + cacheCreate + cacheRead;
            if (ctx > 0) { c.contextPctSum += (ctx / CONTEXT_WINDOW) * 100; c.contextTurnCount++; }
          } catch {}
        }
      }
    } catch {}
  }

  // Pre-compute Kilo CLI costs in one batch query
  const kiloCostCache = {};
  const kiloSessions = sessions.filter(s => s.tool === 'kilo');
  if (kiloSessions.length > 0 && fs.existsSync(KILO_DB)) {
    try {
      const batchRows = execFileSync('sqlite3', [
        KILO_DB,
        `SELECT session_id, data FROM message WHERE json_extract(data, '$.role') = 'assistant' ORDER BY time_created`
      ], { encoding: 'utf8', timeout: 30000, windowsHide: true }).trim();
      if (batchRows) {
        for (const row of batchRows.split('\n')) {
          const sepIdx = row.indexOf('|');
          if (sepIdx < 0) continue;
          const sessId = row.slice(0, sepIdx);
          const jsonStr = row.slice(sepIdx + 1);
          try {
            const msgData = JSON.parse(jsonStr);
            const t = msgData.tokens || {};
            const inp = t.input || 0;
            const out = (t.output || 0) + (t.reasoning || 0);
            const cacheRead = (t.cache && t.cache.read) || 0;
            const cacheCreate = (t.cache && t.cache.write) || 0;
            if (inp === 0 && out === 0) continue;
            if (!kiloCostCache[sessId]) kiloCostCache[sessId] = { cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, contextPctSum: 0, contextTurnCount: 0, model: '' };
            const c = kiloCostCache[sessId];
            if (!c.model && msgData.modelID) c.model = msgData.modelID;
            const pricing = getModelPricing(msgData.modelID || c.model);
            c.inputTokens += inp;
            c.outputTokens += out;
            c.cacheReadTokens += cacheRead;
            c.cacheCreateTokens += cacheCreate;
            c.cost += inp * pricing.input + cacheCreate * pricing.cache_create + cacheRead * pricing.cache_read + out * pricing.output;
            const ctx = inp + cacheCreate + cacheRead;
            if (ctx > 0) { c.contextPctSum += (ctx / CONTEXT_WINDOW) * 100; c.contextTurnCount++; }
          } catch {}
        }
      }
    } catch {}
  }

  for (const s of sessions) {
    let costData;
    if (s.tool === 'opencode' && opencodeCostCache[s.id]) {
      costData = opencodeCostCache[s.id];
    } else if (s.tool === 'kilo' && kiloCostCache[s.id]) {
      costData = kiloCostCache[s.id];
    } else if (s.tool === 'cursor') {
      // Use real token data from Cursor vscdb if available
      const inp = s._cursor_input_tokens || 0;
      const out = s._cursor_output_tokens || 0;
      if (inp > 0 || out > 0) {
        const model = s._cursor_model || '';
        const pricing = getModelPricing(model);
        costData = { cost: inp * pricing.input + out * pricing.output, inputTokens: inp, outputTokens: out, cacheReadTokens: 0, cacheCreateTokens: 0, contextPctSum: 0, contextTurnCount: 0, model: model };
      } else if (s.user_messages > 0 || s.messages > 0) {
        // Fallback: estimate from user prompt count
        const userMsgs = s.user_messages || Math.ceil((s.messages || 0) * 0.07);
        const model = s._cursor_model || 'claude-sonnet';
        const pricing = getModelPricing(model);
        const estInput = userMsgs * 2000;
        const estOutput = userMsgs * 1000;
        costData = { cost: estInput * pricing.input + estOutput * pricing.output, inputTokens: estInput, outputTokens: estOutput, cacheReadTokens: 0, cacheCreateTokens: 0, contextPctSum: 0, contextTurnCount: 0, model: model + '-estimated' };
      } else {
        costData = EMPTY_COST;
      }
    } else {
      costData = computeSessionCost(s.id, s.project);
    }
    const cost = costData.cost;
    const tokens = costData.inputTokens + costData.outputTokens + costData.cacheReadTokens + costData.cacheCreateTokens;
    if (cost === 0 && tokens === 0) {
      if (!agentNoCostData[s.tool]) agentNoCostData[s.tool] = 0;
      agentNoCostData[s.tool]++;
      continue;
    }
    sessionsWithData++;
    totalCost += cost;
    totalTokens += tokens;
    totalInputTokens += costData.inputTokens;
    totalOutputTokens += costData.outputTokens;
    totalCacheReadTokens += costData.cacheReadTokens;
    totalCacheCreateTokens += costData.cacheCreateTokens;

    // Per-agent breakdown
    const agent = s.tool || 'unknown';
    if (!byAgent[agent]) byAgent[agent] = { cost: 0, sessions: 0, tokens: 0, estimated: false, unavailable: false };
    byAgent[agent].cost += cost;
    byAgent[agent].sessions++;
    byAgent[agent].tokens += tokens;
    if (agent === 'codex' || costData.estimated) byAgent[agent].estimated = true;
    if (agent === 'cursor' && costData.model && costData.model.includes('-estimated')) byAgent[agent].estimated = true;
    if (costData.unavailable) byAgent[agent].unavailable = true;
    if (agent === 'opencode' && !costData.model) byAgent[agent].estimated = true;
    if (agent === 'kilo' && !costData.model) byAgent[agent].estimated = true;

    // Context % across all turns
    globalContextPctSum += costData.contextPctSum;
    globalContextTurnCount += costData.contextTurnCount;

    // Date range
    const hasValidDate = isValidLocalDay(s.date);
    const day = hasValidDate ? s.date : 'unknown';
    if (hasValidDate) {
      if (!firstDate || s.date < firstDate) firstDate = s.date;
      if (!lastDate || s.date > lastDate) lastDate = s.date;
    }
    if (!byDay[day]) byDay[day] = { cost: 0, sessions: 0, tokens: 0 };
    byDay[day].cost += cost;
    byDay[day].sessions++;
    byDay[day].tokens += tokens;

    // By week
    if (hasValidDate) {
      const d = parseLocalDayStart(s.date);
      const weekStart = new Date(d);
      weekStart.setDate(d.getDate() - d.getDay());
      const weekKey = fmtLocalDay(weekStart.getTime());
      if (!byWeek[weekKey]) byWeek[weekKey] = { cost: 0, sessions: 0 };
      byWeek[weekKey].cost += cost;
      byWeek[weekKey].sessions++;
    }

    // By project
    const proj = displayProject(s);
    if (!byProject[proj]) byProject[proj] = { cost: 0, sessions: 0, tokens: 0 };
    byProject[proj].cost += cost;
    byProject[proj].sessions++;
    byProject[proj].tokens += tokens;

    sessionCosts.push({ id: s.id, cost, project: proj, date: hasValidDate ? s.date : '', last_ts: s.last_ts || 0 });
  }

  // Sort top sessions by cost
  sessionCosts.sort((a, b) => b.cost - a.cost);

  const days = firstDate && lastDate
    ? Math.max(1, Math.round((parseLocalDayStart(lastDate) - parseLocalDayStart(firstDate)) / 86400000) + 1)
    : 1;

  // Burn rate: derived from already-computed sessionCosts — no extra IO
  const now = Date.now();
  const todayStr = getLocalToday();
  const hoursElapsedToday = (now - parseLocalDayStart(todayStr).getTime()) / 3600000;
  let last1hCost = 0;
  let todayCost = 0;
  for (const sc of sessionCosts) {
    if (sc.last_ts >= now - 3600000) last1hCost += sc.cost;
    if (sc.date === todayStr) todayCost += sc.cost;
  }

  _saveCostDiskCache();

  // Cost breakdown by token type (approximated using Sonnet pricing as baseline).
  // Not perfectly accurate for mixed-model usage, but directionally correct for attribution.
  const p = MODEL_PRICING['claude-sonnet-4-6'];
  const inputCostEst    = totalInputTokens      * p.input;
  const outputCostEst   = totalOutputTokens     * p.output;
  const cacheReadCostEst  = totalCacheReadTokens  * p.cache_read;
  const cacheCreateCostEst = totalCacheCreateTokens * p.cache_create;
  // Cache savings: what cache-read tokens would have cost at full input price
  const cacheSavings = totalCacheReadTokens * (p.input - p.cache_read);
  const totalInputSide = totalInputTokens + totalCacheReadTokens + totalCacheCreateTokens;
  const cacheHitRate = totalInputSide > 0
    ? Math.round(totalCacheReadTokens / totalInputSide * 100) : 0;

  return {
    totalCost,
    totalTokens,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCacheCreateTokens,
    avgContextPct: globalContextTurnCount > 0 ? Math.round(globalContextPctSum / globalContextTurnCount) : 0,
    dailyRate: totalCost / days,
    firstDate,
    lastDate,
    days,
    totalSessions: sessionsWithData,
    totalSessionsAll: sessions.length,
    byDay,
    byWeek,
    byProject,
    topSessions: sessionCosts.slice(0, 10),
    byAgent,
    agentNoCostData,
    last1hCost,
    todayCost,
    hoursElapsedToday: Math.max(1, hoursElapsedToday),
    inputCostEst,
    outputCostEst,
    cacheReadCostEst,
    cacheCreateCostEst,
    cacheSavings,
    cacheHitRate,
  };
}

// ── Active sessions detection ─────────────────────────────

function extractSessionIdFromCommand(cmd, tool) {
  if (!cmd || !tool) return '';

  const safePiId = '[A-Za-z0-9._:-]{1,128}';
  const patternsByTool = {
    qwen: [/(?:^|\s)(?:-r|--resume)\s+([0-9a-f-]{36})(?:\s|$)/i, /(?:^|\s)--session-id\s+([0-9a-f-]{36})(?:\s|$)/i],
    pi: [new RegExp('(?:^|\\s)(?:--resume|--session)\\s+(' + safePiId + ')(?:\\s|$)', 'i')],
    codex: [/(?:^|\s)resume\s+([0-9a-f-]{36})(?:\s|$)/i],
    claude: [/(?:^|\s)--resume\s+([0-9a-f-]{36})(?:\s|$)/i],
  };

  const patterns = patternsByTool[tool] || [];
  for (const pattern of patterns) {
    const match = cmd.match(pattern);
    if (match) return match[1];
  }

  return '';
}

function decodeShellToken(token) {
  if (!token) return '';
  if ((token[0] === "'" && token[token.length - 1] === "'") || (token[0] === '"' && token[token.length - 1] === '"')) {
    const body = token.slice(1, -1);
    if (token[0] === "'") return body.replace(/'\\''/g, "'");
    try { return JSON.parse(token); } catch { return body; }
  }
  return token;
}

function extractPiResumeTargetFromCommand(cmd) {
  const match = String(cmd || '').match(/(?:^|\s)(?:--resume|--session)\s+((?:'[^']*(?:'\\''[^']*)*')|(?:"(?:\\.|[^"])*")|\S+)/);
  return match ? decodeShellToken(match[1]) : '';
}

function findPiSessionByResumeTarget(resumeTarget, allSessions) {
  if (!resumeTarget) return null;
  const resolvedTarget = path.resolve(resumeTarget);
  return (allSessions || []).find(s => s.tool === 'pi' && s.resume_target && path.resolve(s.resume_target) === resolvedTarget) || null;
}

// Which Qwen transcript a pid currently has open, keyed by pid.
// `lsof` is the only precise signal (cwd-matching can't tell two sessions in the
// same folder apart), but it used to run through execSync RIGHT ON the
// /api/active path — which the dashboard polls every 5s. With a 2000ms timeout,
// per pid, that stalled the whole event loop, and the terminal WebSocket data
// pump with it: typing froze while the poll ran. So the lookup is now a cache
// refreshed OFF the loop; callers never wait for lsof.
const _qwenOpenFileCache = new Map();      // pid -> { ts, ids: string[] }
const _qwenOpenFileInflight = new Set();   // pids with a refresh in progress
const QWEN_LSOF_TTL = 30000;               // an agent keeps its transcript open

function _refreshQwenOpenFiles(pid) {
  if (_qwenOpenFileInflight.has(pid)) return;
  _qwenOpenFileInflight.add(pid);
  _execFileAsync('lsof', ['-a', '-p', String(pid), '-Fn'], { timeout: 2000, maxBuffer: 8 * 1024 * 1024 })
    .then(({ stdout }) => {
      const ids = [];
      for (const line of String(stdout || '').split('\n')) {
        const m = line.match(/(\/.*\.qwen\/projects\/.*\/(?:chats|sessions)\/([0-9a-f-]{36})\.jsonl)$/i);
        if (m) ids.push(m[2]);
      }
      _qwenOpenFileCache.set(pid, { ts: Date.now(), ids });
    })
    .catch(() => { _qwenOpenFileCache.set(pid, { ts: Date.now(), ids: [] }); })
    .finally(() => {
      _qwenOpenFileInflight.delete(pid);
      // Bound the map: pids are recycled and agents come and go.
      if (_qwenOpenFileCache.size > 256) {
        for (const [k, v] of _qwenOpenFileCache) {
          if (Date.now() - v.ts > QWEN_LSOF_TTL) _qwenOpenFileCache.delete(k);
        }
      }
    });
}

function findQwenSessionByPid(pid, cwd, allSessions) {
  const byOpenFile = [];
  const byCwd = [];

  const cached = _qwenOpenFileCache.get(pid);
  if (!cached || (Date.now() - cached.ts) > QWEN_LSOF_TTL) _refreshQwenOpenFiles(pid);
  // Until the first refresh lands we simply fall through to the cwd match below,
  // which is the same answer lsof would give for a single session in a folder.
  if (cached) {
    for (const sessionId of cached.ids) {
      const session = allSessions.find(s => s.id === sessionId);
      if (session) byOpenFile.push(session);
    }
  }

  if (cwd) {
    for (const session of allSessions) {
      if (session.tool === 'qwen' && session.project === cwd) byCwd.push(session);
    }
  }

  if (byOpenFile.length > 0) {
    byOpenFile.sort((a, b) => b.last_ts - a.last_ts);
    return { session: byOpenFile[0], source: 'qwen-open-file' };
  }

  if (byCwd.length > 0) {
    byCwd.sort((a, b) => b.last_ts - a.last_ts);
    return { session: byCwd[0], source: 'cwd-match' };
  }

  return null;
}

// ASYNC on purpose: this shells out to `ps aux` (and sometimes `lsof`) and is
// polled by /api/active every second. The old synchronous execSync blocked the
// single Node event loop each tick, which stalled the Workspace pty's I/O — the
// "input freezes for a moment" bug. Async execFile keeps it off the loop.
async function getActiveSessions() {
  const active = [];
  const seenPids = new Set();

  // 1. Claude Code — read PID files for session ID mapping
  const sessionsDir = path.join(CLAUDE_DIR, 'sessions');
  const claudePidMap = {}; // pid → {sessionId, cwd, startedAt}
  if (fs.existsSync(sessionsDir)) {
    for (const file of fs.readdirSync(sessionsDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(sessionsDir, file), 'utf8'));
        if (data.pid) claudePidMap[data.pid] = data;
      } catch {}
    }
  }

  // 2. Scan ALL agent processes via ps
  const agentPatterns = [
    { pattern: 'claude', tool: 'claude', match: /\/claude\s|^claude\s|\bclaude\b/ },
    { pattern: 'codex', tool: 'codex', match: /\/codex\s|^codex\s|codex app-server|\bcodex\b/ },
    { pattern: 'qwen', tool: 'qwen', match: /(?:^|[\/\s])qwen(?:\s|$)/ },
    { pattern: 'omp', tool: 'pi', match: /(?:^|[\/\s])(?:omp|omp\.cmd|pi)(?:\s|$)/ },
    { pattern: 'opencode', tool: 'opencode', match: /\/opencode\s|^opencode\s|\bopencode\b/ },
    { pattern: 'kiro', tool: 'kiro', match: /kiro-cli/ },
    { pattern: 'cursor-agent', tool: 'cursor', match: /cursor-agent/ },
    { pattern: 'kilo', tool: 'kilo', match: /@kilocode\/cli|\/bin\/kilo\s|^kilo\s/ },
  ];

  // Skip process scanning on Windows (no ps/grep)
  if (process.platform === 'win32') return active;

  try {
    const psOut = (await _execAsync(
      'ps aux 2>/dev/null | grep -E "claude|codex|qwen|omp|omp.cmd|(^|[[:space:]/])pi([[:space:]]|$)|opencode|kiro-cli|cursor-agent|kilo" | grep -v grep || true',
      { encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024 }
    )).stdout;

    const allSessions = loadSessions();

    for (const line of psOut.split('\n').filter(Boolean)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 11) continue;

      const pid = parseInt(parts[1]);
      if (seenPids.has(pid)) continue;

      const cpu = parseFloat(parts[2]) || 0;
      const rss = parseInt(parts[5]) || 0;
      const stat = parts[7] || '';
      const cmd = parts.slice(10).join(' ');

      // Determine tool
      let tool = '';
      for (const ap of agentPatterns) {
        if (ap.match.test(cmd)) { tool = ap.tool; break; }
      }
      if (!tool) continue;

      // Skip node/npm/shell wrappers, MCP servers, plugins — only main agent processes
      if (cmd.includes('node bin/cli') || /(^|\s)npm(\s|$)/.test(cmd) || /(^|\s)grep(\s|$)/.test(cmd)) continue;
      // Skip GUI desktop apps whose name/path contains an agent word but which
      // are NOT CLI agents — most notably the Claude *Desktop* chat app, whose
      // Electron helpers live under `/Applications/Claude.app/…/Claude Helper`
      // and match the loose `\bclaude\b` pattern. Electron subprocesses are
      // identified by their `--type=<renderer|utility|gpu-process|zygote|…>`
      // flag; the bundle helpers by their `.app/Contents/{Frameworks,MacOS}/`
      // path. Neither is ever a coding-agent session.
      if (/--type=(renderer|utility|gpu-process|zygote|broker|crashpad|ppapi|sandbox)/.test(cmd)) continue;
      if (/\.app\/Contents\/(Frameworks|MacOS)\//.test(cmd)) continue;
      if (/(^|\/)(Claude|Cursor|Code) Helper/.test(cmd)) continue;
      if (cmd.includes('mcp-server') || cmd.includes('mcp_server') || cmd.includes('/mcp/') || cmd.includes('/mcp-servers/')) continue;
      if (cmd.includes('/plugins/') || cmd.includes('plugin-') || cmd.includes('app-server-broker')) continue;
      if (cmd.includes('.claude/') && !cmd.includes('claude ') && tool === 'claude') continue;
      if (cmd.includes('.codex/') && !cmd.includes('codex ') && tool === 'codex') continue;
      if (cmd.includes('.kilo/') && !cmd.includes('kilo ') && tool === 'kilo') continue;
      if (cmd.includes('.local/share/kilo/') && tool === 'kilo') continue;
      if (cmd.includes('sqlite3') && tool === 'kilo') continue;

      seenPids.add(pid);

      // Get session ID from Claude PID files
      let sessionId = '';
      let cwd = '';
      let startedAt = 0;
      let sessionSource = '';
      const explicitSessionId = extractSessionIdFromCommand(cmd, tool);
      if (explicitSessionId) {
        sessionId = explicitSessionId;
        sessionSource = 'cmd-arg';
      }
      if (tool === 'pi') {
        const piResumeTarget = extractPiResumeTargetFromCommand(cmd);
        const piMatch = findPiSessionByResumeTarget(piResumeTarget, allSessions);
        if (piMatch) {
          sessionId = piMatch.id;
          sessionSource = 'cmd-arg';
        }
      }
      if (claudePidMap[pid]) {
        sessionId = claudePidMap[pid].sessionId || '';
        cwd = claudePidMap[pid].cwd || '';
        startedAt = claudePidMap[pid].startedAt || 0;
        if (sessionId) sessionSource = 'pid-file';
      }

      // Try to get cwd if not from PID file:
      //   1) /proc/<pid>/cwd readlink on Linux — fast, reliable, no spawn
      //   2) lsof -a -p <pid> -d cwd -Fn — fallback (macOS, or restricted Linux)
      // lsof can output a path suffixed with " (readlink: Permission denied)"
      // when it cannot resolve the link; we discard such results.
      if (!cwd) {
        if (process.platform === 'linux' && Number.isFinite(pid) && pid > 0) {
          try {
            const linkTarget = fs.readlinkSync(`/proc/${pid}/cwd`);
            if (linkTarget && linkTarget.startsWith('/')) cwd = linkTarget;
          } catch {}
        }
      }
      if (!cwd) {
        try {
          const lsofOut = (await _execFileAsync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: 2000 })).stdout;
          // -F output is line-oriented; cwd path lives on a line starting with "n".
          // Anchor to start-of-line (multiline flag) so we don't depend on a
          // preceding newline, and tolerate non-path lines mixed in.
          const match = lsofOut.match(/^n(\/[^\n]*)/m);
          if (match) {
            let p = match[1].trim();
            // Strip lsof's trailing "(readlink: …)" annotation if present.
            const errIdx = p.indexOf(' (');
            if (errIdx !== -1) p = p.slice(0, errIdx).trim();
            // Reject pseudo-paths we know are unusable for session matching.
            if (p && p.startsWith('/') && !p.startsWith('/proc/')) cwd = p;
          }
        } catch {}
      }

      // Try to find session ID by matching cwd + tool to loaded sessions
      if (!sessionId) {
        let match = null;
        if (tool === 'qwen') {
          const qwenMatch = findQwenSessionByPid(pid, cwd, allSessions);
          if (qwenMatch) {
            match = qwenMatch.session;
            sessionSource = qwenMatch.source;
          }
        } else if (cwd) {
          // For codex, multiple sessions may share the same cwd over time —
          // prefer the most recently modified one rather than the first hit.
          const candidates = allSessions.filter(s => s.tool === tool && s.project === cwd);
          if (candidates.length) {
            candidates.sort((a, b) => (b.last_ts || 0) - (a.last_ts || 0));
            match = candidates[0];
            sessionSource = 'cwd-match';
          }
        }
        if (match) {
          sessionId = match.id;
        }
        // If still no match: fall back to the latest session of this tool
        // ONLY when we have no cwd at all. With a known cwd, returning some
        // arbitrary "latest" session is misleading — leave sessionId empty
        // and mark the source as unmatched so the UI can show it honestly.
        if (!sessionId) {
          if (!cwd) {
            const latest = allSessions.filter(s => s.tool === tool).sort((a,b) => b.last_ts - a.last_ts)[0];
            if (latest) {
              sessionId = latest.id;
              sessionSource = 'fallback-latest';
            }
          } else {
            sessionSource = 'unmatched';
          }
        }
      }

      const status = cpu < 1 && (stat.includes('S') || stat.includes('T')) ? 'waiting' : 'active';

      active.push({
        pid: pid,
        sessionId: sessionId,
        cwd: cwd,
        startedAt: startedAt,
        kind: tool,
        entrypoint: tool,
        status: status,
        cpu: cpu,
        memoryMB: Math.round(rss / 1024),
        _sessionSource: sessionSource,
      });
    }
  } catch {}

  // Collapse wrapper/child duplicates into one visible live session.
  const deduped = new Map();
  for (const entry of active) {
    const key = entry.sessionId ? `${entry.kind}:${entry.sessionId}` : `pid:${entry.pid}`;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, entry);
      continue;
    }

    const existingScore =
      (existing.sessionId ? 100 : 0) +
      (existing.status === 'active' ? 10 : 0) +
      Math.min(9, Math.round(existing.cpu));
    const entryScore =
      (entry.sessionId ? 100 : 0) +
      (entry.status === 'active' ? 10 : 0) +
      Math.min(9, Math.round(entry.cpu));

    if (entryScore > existingScore) deduped.set(key, entry);
  }

  // Tag each live agent with `local`: true when its process tree descends from
  // a codbash browser-pty pane, false when it runs in an EXTERNAL native
  // terminal (iTerm/Terminal.app/Warp/cmux…). Nothing is dropped — the Workspace
  // "Running agents" tree shows both: local rows jump to their pane (matched by
  // `ptyPid`), external rows raise the real window via /api/focus. See
  // docs/design/running-agents-external.md.
  return await _tagCodbashAgents(Array.from(deduped.values()));
}

// Pure ancestry tagging: return a new array where each agent carries
// `local=true` iff walking its pid→ppid chain reaches a live codbash-pty pid
// in `live` (Set<number>); otherwise `local=false` (external terminal). Never
// mutates inputs; the walk is depth-bounded so a ppid cycle can't hang.
// A local agent also carries `ptyPid` — the codbash pane shell it descends
// from — so the frontend can jump to that exact pane even when several panes
// share one cwd.
function _tagLocalAgents(active, live, ppidOf) {
  return active.map(a => {
    let pid = a.pid, depth = 0, local = false;
    while (pid && depth < 16) {
      if (live.has(pid)) { local = true; break; }
      pid = ppidOf.get(pid);
      depth++;
    }
    return local ? { ...a, local, ptyPid: pid } : { ...a, local };
  });
}

// Async wrapper: builds the live-pty set + pid→ppid map (one off-loop `ps`),
// then tags. Fails OPEN by marking every agent external (local=false) so a
// transient `ps` error surfaces agents rather than hiding them.
async function _tagCodbashAgents(active) {
  const asExternal = () => active.map(a => ({ ...a, local: false }));
  let ptyRegistry;
  try { ptyRegistry = require('./pty-registry'); } catch { return asExternal(); }
  if (process.platform === 'win32') return asExternal(); // no ppid scan here
  const live = new Set(ptyRegistry.all());

  // Build a pid→ppid map in one cheap (async, off-loop) call so we can walk each
  // agent's ancestry without blocking the event loop.
  const ppidOf = new Map();
  try {
    const out = (await _execFileAsync('ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024 })).stdout;
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (m) ppidOf.set(parseInt(m[1], 10), parseInt(m[2], 10));
    }
  } catch { return asExternal(); } // fail open

  return _tagLocalAgents(active, live, ppidOf);
}

// ── Leaderboard stats ─────────────────────────────────────

const ANON_NAMES_ADJ = ['brave','swift','calm','bold','keen','wise','cool','fast','wild','epic','rare','pure','warm','dark','deep','fair','free','glad','gold','iron'];
const ANON_NAMES_NOUN = ['fox','owl','cat','wolf','bear','hawk','lion','deer','hare','crow','lynx','moth','seal','wren','dove','frog','newt','crab','swan','kite'];

function getOrCreateAnonId() {
  const configDir = path.join(os.homedir(), '.codedash');
  const idFile = path.join(configDir, 'anon-id.json');
  try {
    const data = JSON.parse(fs.readFileSync(idFile, 'utf8'));
    if (data.id && data.name) return data;
  } catch {}
  // Generate new
  const id = require('crypto').randomUUID();
  const adj = ANON_NAMES_ADJ[Math.floor(Math.random() * ANON_NAMES_ADJ.length)];
  const noun = ANON_NAMES_NOUN[Math.floor(Math.random() * ANON_NAMES_NOUN.length)];
  const num = Math.floor(Math.random() * 100);
  const name = adj + '-' + noun + '-' + num;
  const data = { id, name, createdAt: new Date().toISOString() };
  if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(idFile, JSON.stringify(data, null, 2));
  return data;
}

const fmtLocalDay = (ts) => {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
};

function leaderboardAgentKey(session) {
  if (!session || typeof session !== 'object') return 'unknown';
  if (session.tool === 'pi') return session.agent_variant === 'ohmypi' ? 'ohmypi' : 'pi';
  return session.tool || 'unknown';
}

function getLocalToday() {
  return fmtLocalDay(Date.now());
}

function parseLocalDayStart(day) {
  if (typeof day !== 'string') return new Date(NaN);
  const match = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return new Date(NaN);
  const parsed = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (
    parsed.getFullYear() !== Number(match[1]) ||
    parsed.getMonth() !== Number(match[2]) - 1 ||
    parsed.getDate() !== Number(match[3])
  ) {
    return new Date(NaN);
  }
  return parsed;
}

function isValidLocalDay(day) {
  return !Number.isNaN(parseLocalDayStart(day).getTime());
}

function getLocalTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

function getUtcOffsetMinutes(ts = Date.now()) {
  return -new Date(ts).getTimezoneOffset();
}

function computeCurrentStreak(daily, today = getLocalToday()) {
  const activeDays = new Set((daily || []).map(d => d && d.date).filter(Boolean));
  const dt = parseLocalDayStart(today);
  if (Number.isNaN(dt.getTime())) return 0;

  let streak = 0;
  for (let i = 0; i < 365; i++) {
    const day = fmtLocalDay(dt.getTime());
    if (!activeDays.has(day)) break;
    streak++;
    dt.setDate(dt.getDate() - 1);
  }
  return streak;
}

// Disk cache for per-session daily message breakdown
const DAILY_STATS_CACHE_FILE = path.join(os.tmpdir(), 'codbash-daily-stats-cache.json');
let _dailyStatsDiskCache = null;

function _loadDailyStatsDiskCache() {
  if (_dailyStatsDiskCache) return;
  try {
    if (fs.existsSync(DAILY_STATS_CACHE_FILE)) {
      _dailyStatsDiskCache = JSON.parse(fs.readFileSync(DAILY_STATS_CACHE_FILE, 'utf8'));
    }
  } catch {}
  if (!_dailyStatsDiskCache) _dailyStatsDiskCache = {};
}

function _saveDailyStatsDiskCache() {
  if (!_dailyStatsDiskCache) return;
  try {
    atomicWriteJson(DAILY_STATS_CACHE_FILE, _dailyStatsDiskCache);
  } catch {}
}

function _computeSessionDailyBreakdown(s, found) {
  const msgsByDay = {};
  const tsByDay = {};

  const addMsg = (day, ts) => {
    if (!day) return;
    msgsByDay[day] = (msgsByDay[day] || 0) + 1;
    const normalizedTs = typeof ts === 'number' ? normalizeTimestampMs(ts) : parseTimestampMs(ts);
    if (!Number.isFinite(normalizedTs) || normalizedTs <= 0) return;
    if (!tsByDay[day]) tsByDay[day] = { first: normalizedTs, last: normalizedTs };
    if (normalizedTs < tsByDay[day].first) tsByDay[day].first = normalizedTs;
    if (normalizedTs > tsByDay[day].last) tsByDay[day].last = normalizedTs;
  };

  try {
    // Copilot: use optimized parser instead of line-by-line generic JSONL scan
    if (found.format === 'copilot-chat') {
      let data;
      if (found.file.endsWith('.jsonl')) {
        data = parseCopilotJsonl(found.file);
      } else {
        data = parseCopilotJson(found.file);
      }
      for (const req of (data.requests || [])) {
        if (!req.message || !req.message.text || !req.message.text.trim()) continue;
        const ts = req.timestamp || data.creationDate || s.first_ts;
        const day = ts ? fmtLocalDay(ts) : (s.date || fmtLocalDay(s.last_ts));
        addMsg(day, ts || s.first_ts);
      }
      return { msgsByDay, tsByDay };
    }

    const lines = readLines(found.file);
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        let isUser = false;
        let hasText = false;
        let ts = 0;

        if (found.format === 'claude') {
          if (!isRealUserPrompt(entry)) continue;
          isUser = true;
          if (entry.timestamp) ts = typeof entry.timestamp === 'number' ? entry.timestamp : new Date(entry.timestamp).getTime();
          const c = entry.message && entry.message.content;
          if (typeof c === 'string' && c.trim()) hasText = true;
          else if (Array.isArray(c)) { for (const p of c) { if (p.type === 'text' && p.text && p.text.trim()) { hasText = true; break; } } }
        } else if (found.format === 'qwen') {
          if (entry.type !== 'user') continue;
          isUser = true;
          if (entry.timestamp) ts = parseTimestamp(entry.timestamp);
          hasText = !!extractQwenText((((entry.message || {}).parts)));
        } else if (found.format === 'cursor') {
          if (entry.role !== 'user') continue;
          isUser = true;
          ts = s.first_ts;
          const c = (entry.message || {}).content;
          if (Array.isArray(c)) { for (const p of c) { if (p.type === 'text' && p.text && p.text.replace(/<\/?user_query>/g,'').trim()) { hasText = true; break; } } }
          else if (typeof c === 'string' && c.trim()) hasText = true;
        } else if (found.format === 'codex') {
          if (entry.type === 'response_item' && entry.payload && entry.payload.role === 'user') {
            isUser = true;
            ts = parseEntryTimestampMs(entry);
            const content = extractContent(entry.payload.content);
            hasText = !!(content && content.trim() && !isSystemMessage(content));
          } else continue;
        }

        if (!isUser || !hasText) continue;
        const normalizedTs = normalizeTimestampMs(ts);
        const fallbackTs = Number.isFinite(s.first_ts) && s.first_ts > 0 ? s.first_ts : NaN;
        const effectiveTs = Number.isFinite(normalizedTs) && normalizedTs > 0 ? normalizedTs : fallbackTs;
        const fallbackDay = isValidLocalDay(s.date) ? s.date : (Number.isFinite(s.last_ts) && s.last_ts > 0 ? fmtLocalDay(s.last_ts) : '');
        const day = Number.isFinite(effectiveTs) && effectiveTs > 0 ? fmtLocalDay(effectiveTs) : fallbackDay;
        addMsg(day, effectiveTs);
      } catch {}
    }
  } catch {}
  return { msgsByDay, tsByDay };
}

// Daily stats result cache
const DAILY_RESULT_CACHE_FILE = path.join(os.tmpdir(), 'codbash-daily-result-cache.json');
let _dailyResultCache = null;
let _dailyResultCacheKey = null;

function getDailyStats(sessions) {
  const key = _analyticsKey(sessions);
  if (_dailyResultCache && _dailyResultCacheKey === key) return _dailyResultCache;

  // Try disk cache
  if (!_dailyResultCache) {
    try {
      if (fs.existsSync(DAILY_RESULT_CACHE_FILE)) {
        const cached = JSON.parse(fs.readFileSync(DAILY_RESULT_CACHE_FILE, 'utf8'));
        if (cached._key === key) {
          _dailyResultCache = cached.data;
          _dailyResultCacheKey = key;
          return cached.data;
        }
      }
    } catch {}
  }

  const result = _computeDailyStats(sessions);
  _dailyResultCache = result;
  _dailyResultCacheKey = key;
  try { fs.writeFileSync(DAILY_RESULT_CACHE_FILE, JSON.stringify({ _key: key, data: result })); } catch {}
  return result;
}

function _computeDailyStats(sessions) {
  const byDay = {};
  const ensureDay = (date) => {
    if (!byDay[date]) byDay[date] = { date, sessions: 0, messages: 0, hours: 0, cost: 0, agents: {} };
    return byDay[date];
  };

  _loadDailyStatsDiskCache();

  for (const s of sessions) {
    if (!s.first_ts || !s.last_ts) continue;
    const tool = leaderboardAgentKey(s);

    // Cost per session
    const costData = computeSessionCost(s.id, s.project);
    const sessionCost = (costData && costData.cost) || 0;

    // For sessions with detail files — read actual message timestamps
    const found = s.has_detail ? findSessionFile(s.id, s.project) : null;
    if (found && found.format !== 'opencode' && found.format !== 'kiro' && found.format !== 'kilo' && found.format !== 'cursor' && fs.existsSync(found.file)) {
      // Check disk cache for daily breakdown
      let breakdown;
      let dailyCacheKey = '';
      try {
        const stat = fs.statSync(found.file);
        dailyCacheKey = found.file + '|' + stat.mtimeMs + '|' + stat.size;
      } catch {}
      if (dailyCacheKey && _dailyStatsDiskCache[dailyCacheKey]) {
        breakdown = _dailyStatsDiskCache[dailyCacheKey];
      } else {
        breakdown = _computeSessionDailyBreakdown(s, found);
        if (dailyCacheKey) _dailyStatsDiskCache[dailyCacheKey] = breakdown;
      }
      const { msgsByDay, tsByDay } = breakdown;

      const dayKeys = Object.keys(msgsByDay);
      if (dayKeys.length > 0) {
        const totalMsgs = dayKeys.reduce((a, k) => a + msgsByDay[k], 0) || 1;
        for (const day of dayKeys) {
          const d = ensureDay(day);
          d.sessions++;
          d.messages += msgsByDay[day];
          const dayHours = tsByDay[day] ? Math.min((tsByDay[day].last - tsByDay[day].first) / 3600000, 16) : 0;
          d.hours += dayHours;
          d.cost += sessionCost * (msgsByDay[day] / totalMsgs); // cost proportional to messages
          d.agents[tool] = (d.agents[tool] || 0) + 1;
        }
        continue; // done with this session
      }
    }

    // Fallback for non-Claude or sessions without detail: single-day attribution
    const day = isValidLocalDay(s.date) ? s.date : (Number.isFinite(s.last_ts) ? fmtLocalDay(s.last_ts) : 'unknown');
    const d = ensureDay(day);
    d.sessions++;
    // Use exact user_messages count if available, otherwise estimate
    if (s.user_messages > 0) {
      d.messages += s.user_messages;
    } else {
      const totalMsgEst = s.detail_messages || s.messages || 0;
      d.messages += Math.ceil(totalMsgEst * 0.5);
    }
    d.hours += Math.min((s.last_ts - s.first_ts) / 3600000, 16);
    d.cost += sessionCost;
    d.agents[tool] = (d.agents[tool] || 0) + 1;
  }

  // Round
  for (const d of Object.values(byDay)) {
    d.hours = Math.round(d.hours * 10) / 10;
    d.cost = Math.round(d.cost * 100) / 100;
  }
  _saveDailyStatsDiskCache();
  return Object.values(byDay).sort((a, b) => b.date.localeCompare(a.date));
}

let _lbCache = null;
let _lbCacheTs = 0;
const LB_CACHE_TTL = 60000; // 60 seconds

function getLeaderboardStats() {
  const now = Date.now();
  if (_lbCache && (now - _lbCacheTs) < LB_CACHE_TTL) return _lbCache;

  const sessions = loadSessions();
  const anon = getOrCreateAnonId();
  const daily = getDailyStats(sessions);

  // Totals
  let totalMessages = 0, totalHours = 0, totalCost = 0, totalSessions = sessions.length;
  let totalInteractions = 0; // all user messages including tool_result (for "automation god" metric)
  const agentTotals = {};
  for (const d of daily) {
    totalMessages += d.messages;
    totalHours += d.hours;
    totalCost += d.cost;
    for (const [agent, count] of Object.entries(d.agents)) {
      agentTotals[agent] = (agentTotals[agent] || 0) + count;
    }
  }
  for (const s of sessions) {
    totalInteractions += s.total_interactions || s.user_messages || 0;
  }

  // Today
  const today = getLocalToday();
  const todayStats = daily.find(d => d.date === today) || { sessions: 0, messages: 0, hours: 0, cost: 0, agents: {} };

  // Streak (consecutive days with sessions)
  const streak = computeCurrentStreak(daily, today);

  const result = {
    anon,
    today: todayStats,
    totals: { sessions: totalSessions, messages: totalMessages, interactions: totalInteractions, hours: Math.round(totalHours * 10) / 10, cost: Math.round(totalCost * 100) / 100 },
    agents: agentTotals,
    streak,
    daily: daily.slice(0, 30), // last 30 days
    activeDays: daily.length,
    timezone: getLocalTimezone(),
    utcOffsetMinutes: getUtcOffsetMinutes(),
  };
  _lbCache = result;
  _lbCacheTs = Date.now();
  return result;
}

module.exports = {
  loadSessions,
  loadSessionDetail,
  getProjectGitInfo,
  getLeaderboardStats,
  getOrCreateAnonId,
  deleteSession,
  getGitCommits,
  exportSessionMarkdown,
  getSessionPreview,
  searchFullText,
  getActiveSessions,
  getSessionReplay,
  getCostAnalytics,
  computeSessionCost,
  MODEL_PRICING,
  findSessionFile,
  extractContent,
  claudeProjectKey,
  isSystemMessage,
  loadOpenCodeDetail,
  loadCopilotDetail,
  CLAUDE_DIR,
  CODEX_DIR,
  QWEN_DIR,
  PI_AGENT_DIR,
  PI_SESSIONS_DIR,
  OMP_AGENT_DIR,
  OMP_SESSIONS_DIR,
  OPENCODE_DB,
  KIRO_DB,
  COPILOT_SESSION_DIR,
  COPILOT_JB_DIR,
  KILO_DB,
  HISTORY_FILE,
  PROJECTS_DIR,
  __test: {
    _tagLocalAgents,
    parseWslDistroList,
    getWslDistroList,
    getRunningWslDistroSet,
    filterWslDistrosForProcessScan,
    buildWslUncPath,
    normalizeProjectPath,
    shortenHomePath,
    displayProject,
    detectWindowsWslHomes,
    parseStructuredWrapper,
    parseStructuredFields,
    parseClaudeTaskNotification,
    parseClaudeStructuredMessage,
    parseStructuredMessage,
    isFilteredClaudeStructuredMessage,
    parseCodexSessionFile,
    _computeSessionDailyBreakdown,
    fmtLocalDay,
    getLocalToday,
    parseLocalDayStart,
    getLocalTimezone,
    getUtcOffsetMinutes,
    computeCurrentStreak,
    _parseMainWorktree,
    resolveGitRoot,
    ALL_HOMES,
    listPiSessionFiles,
    extractPiText,
    normalizePiUsage,
    parsePiSessionFile,
    loadPiDetail,
    scanPiSessions,
    leaderboardAgentKey,
    _piSessionDirMtimes,
    extractPiResumeTargetFromCommand,
    findPiSessionByResumeTarget,
    _sessionsNeedRescan,
    _updateScanMarkers,
    scanKiroCliSessions,
    loadKiroCliDetail,
  },
};
