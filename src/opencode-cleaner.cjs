'use strict';

/**
 * OpenCode 本地便携式一键交互清理工具
 * ------------------------------------------------------------
 * 特性：
 * 1. 零第三方依赖，基于 Node.js 内置 node:sqlite（SQLite 3.43+），支持 FTS5 contentless_delete=1 触发器。
 * 2. 支持直接通过 node 运行，或使用 Node --build-sea 编译为免环境单文件 .exe。
 * 3. A/B 双区透明展示 + 二级会话清单下钻 + 全局历史孤儿与超大日志 GC 维护。
 * 4. 硬锁定安全护栏：永远只删 OpenCode 数据库记录、索引与内部缓存，绝不触碰本地项目文件夹。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

// ============================================================
// 基础工具与路径安全护栏
// ============================================================

/** 判断当前是否作为主入口或 SEA 可执行程序运行 */
function isMainExecution() {
  try {
    const sea = require('node:sea');
    if (sea && typeof sea.isSea === 'function' && sea.isSea()) {
      return true;
    }
  } catch {
    // 非 SEA 环境忽略
  }
  return require.main === module;
}

/** 获取工具运行根目录（兼容 SEA 单文件 exe 与普通脚本模式） */
function getToolBaseDir() {
  try {
    const sea = require('node:sea');
    if (sea && typeof sea.isSea === 'function' && sea.isSea()) {
      return path.dirname(process.execPath);
    }
  } catch {
    // 非 SEA 环境忽略
  }
  return path.resolve(__dirname, '..');
}

/** 统一路径斜杠与大小写格式（仅用于比较） */
function normalizePathKey(p) {
  if (!p) return '';
  let resolved = path.normalize(String(p)).replace(/\\/g, '/');
  if (resolved.length > 3 && resolved.endsWith('/')) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 校验 target 是否严格位于 root 之下（防止路径穿越误删外部目录） */
function isSafeSubPath(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rootKey = normalizePathKey(resolvedRoot);
  const targetKey = normalizePathKey(resolvedTarget);
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
  return targetKey.startsWith(prefix) && targetKey !== rootKey;
}

/** 校验单个目录名/文件名不包含路径分隔符或穿越字符 */
function isSafeEntryName(name) {
  if (!name || typeof name !== 'string') return false;
  return !name.includes('..') && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

/** 安全删除指定根目录下的一级或多级子目录 */
function safeRemoveDir(rootDir, targetDir) {
  if (!isSafeSubPath(rootDir, targetDir)) return false;
  if (!fs.existsSync(targetDir)) return false;
  fs.rmSync(targetDir, { recursive: true, force: true });
  return true;
}

/** 格式化字节数为 MB */
function formatMB(bytes) {
  return `${((Number(bytes) || 0) / 1024 / 1024).toFixed(2)} MB`;
}

/** 将毫秒或秒时间戳格式化为本地时间 YYYY-MM-DD HH:mm */
function formatLocalTime(ts) {
  if (!ts) return '-';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '-';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 递归统计目录总字节数与文件数（仅用于 OpenCode 内部缓存目录） */
function getDirStats(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else {
        files++;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // 忽略无权限或瞬态文件
        }
      }
    }
  }
  return { bytes, files };
}

/** 字符串显示截断（兼容中文宽字符） */
function truncateText(str, maxLen) {
  if (!str) return '';
  const clean = String(str).replace(/[\r\n]+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 1)) + '…';
}

/** 检查是否为系统根目录、用户主目录、配置目录或包含其他项目的宽泛父目录 */
function detectBroadSystemPath(targetPath, allOtherPaths) {
  const key = normalizePathKey(targetPath);
  if (!key) return false;

  // 磁盘根目录（如 c:/、d:/）
  if (/^[a-z]:\/?$/.test(key) || key === '/') return true;

  const homeKey = normalizePathKey(os.homedir());
  const configKey = normalizePathKey(path.join(os.homedir(), '.config', 'opencode'));
  const docsKey = normalizePathKey(path.join(os.homedir(), 'Documents'));
  // 兼容部分中文系统文档转移到 D:\<User>\Documents 的情况
  if (key === homeKey || key === configKey || key === docsKey || /\/documents$/.test(key)) {
    return true;
  }

  // 若该路径是其他已存在项目的直接父级目录，也视作宽泛父目录
  const prefix = key.endsWith('/') ? key : `${key}/`;
  for (const other of allOtherPaths) {
    const otherKey = normalizePathKey(other);
    if (otherKey && otherKey !== key && otherKey.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/** 检查是否为受保护的全局配置目录（服务重启时会自动重建） */
function isProtectedConfigPath(targetPath) {
  const key = normalizePathKey(targetPath);
  const configKey = normalizePathKey(path.join(os.homedir(), '.config', 'opencode'));
  const xdgConfigKey = process.env.XDG_CONFIG_HOME
    ? normalizePathKey(path.join(process.env.XDG_CONFIG_HOME, 'opencode'))
    : '';
  return key === configKey || (xdgConfigKey && key === xdgConfigKey);
}

/** 获取数据库中已存在的表名集合（用于兼容不同 OpenCode 版本 Schema） */
function getExistingTables(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all();
  return new Set(rows.map((r) => r.name));
}

/** 从 OpenCode Git 快照目录的 config 或 alternates 文件反向解析 worktree 路径 */
function parseSnapshotWorktree(snapDir) {
  // 优先解析 git config 中的 worktree = ...
  const cfgPath = path.join(snapDir, 'config');
  if (fs.existsSync(cfgPath)) {
    try {
      const content = fs.readFileSync(cfgPath, 'utf8');
      const m = content.match(/^\s*worktree\s*=\s*(.+?)\s*$/m);
      if (m && m[1]) {
        const raw = m[1].trim().replace(/^"(.*)"$/, '$1').replace(/\\\\/g, '\\');
        if (raw) return raw;
      }
    } catch {
      // 忽略读取错误，尝试回退 alternates
    }
  }

  // 回退解析 objects/info/alternates（如 D:\Foo\Bar\.git\objects）
  const altPath = path.join(snapDir, 'objects', 'info', 'alternates');
  if (fs.existsSync(altPath)) {
    try {
      const lines = fs.readFileSync(altPath, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (const line of lines) {
        const cleaned = line.replace(/[\\/]\.git[\\/]objects[\\/]?$/i, '');
        if (cleaned && cleaned !== line) {
          return cleaned;
        }
      }
    } catch {
      // 忽略读取错误
    }
  }
  return null;
}

/**
 * 扫描 dataDir/snapshot 下的所有快照目录：
 * - snapshot/<project_id>
 * - snapshot/global/<hash>（解析 Git worktree 反向映射）
 */
function scanSnapshotMap(dataDir) {
  const snapRoot = path.join(dataDir, 'snapshot');
  const byProjectId = new Map();
  const byWorktreeKey = new Map();
  const globalEntries = [];
  let totalBytes = 0;

  if (!dataDir || !fs.existsSync(snapRoot)) {
    return { snapRoot, byProjectId, byWorktreeKey, globalEntries, totalBytes };
  }

  let topEntries = [];
  try {
    topEntries = fs.readdirSync(snapRoot, { withFileTypes: true });
  } catch {
    return { snapRoot, byProjectId, byWorktreeKey, globalEntries, totalBytes };
  }

  for (const ent of topEntries) {
    if (!ent.isDirectory() || !isSafeEntryName(ent.name)) continue;
    const topDir = path.join(snapRoot, ent.name);

    if (ent.name === 'global') {
      let subEntries = [];
      try {
        subEntries = fs.readdirSync(topDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sub of subEntries) {
        if (!sub.isDirectory() || !isSafeEntryName(sub.name)) continue;
        const subDir = path.join(topDir, sub.name);
        const stats = getDirStats(subDir);
        const worktree = parseSnapshotWorktree(subDir);
        const wKey = worktree ? normalizePathKey(worktree) : '';
        const item = {
          name: sub.name,
          dirPath: subDir,
          worktree,
          wKey,
          bytes: stats.bytes,
          files: stats.files,
        };
        globalEntries.push(item);
        totalBytes += stats.bytes;
        if (wKey) {
          if (!byWorktreeKey.has(wKey)) byWorktreeKey.set(wKey, []);
          byWorktreeKey.get(wKey).push(item);
        }
      }
    } else {
      const stats = getDirStats(topDir);
      const item = {
        name: ent.name,
        dirPath: topDir,
        bytes: stats.bytes,
        files: stats.files,
      };
      byProjectId.set(ent.name, item);
      totalBytes += stats.bytes;
    }
  }

  return { snapRoot, byProjectId, byWorktreeKey, globalEntries, totalBytes };
}

// ============================================================
// 命令行参数解析与交互输入封装
// ============================================================

function parseArgs(argv) {
  const opts = {
    dbPath: null,
    dryRun: false,
    gui: false,
    cli: false,
    noBrowser: false,
    gc: false,
    help: false,
    noService: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) {
      opts.dbPath = path.resolve(argv[++i]);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--gui') {
      opts.gui = true;
    } else if (arg === '--cli') {
      opts.cli = true;
    } else if (arg === '--no-browser') {
      opts.noBrowser = true;
    } else if (arg === '--gc') {
      opts.gc = true;
    } else if (arg === '--no-service') {
      opts.noService = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

function createPrompter() {
  let closed = false;
  const lineQueue = [];
  const waiterQueue = [];

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (waiterQueue.length > 0) {
      const resolve = waiterQueue.shift();
      resolve(trimmed);
    } else {
      lineQueue.push(trimmed);
    }
  });

  rl.on('close', () => {
    closed = true;
    while (waiterQueue.length > 0) {
      const resolve = waiterQueue.shift();
      resolve('q');
    }
  });

  const ask = (promptText) =>
    new Promise((resolve) => {
      process.stdout.write(promptText);
      if (lineQueue.length > 0) {
        resolve(lineQueue.shift());
        return;
      }
      if (closed) {
        resolve('q');
        return;
      }
      waiterQueue.push(resolve);
    });

  const close = () => {
    if (!closed) rl.close();
  };
  return { ask, close, isClosed: () => closed && lineQueue.length === 0 };
}

// ============================================================
// 环境探测与 OpenCode 服务/锁管理（异步高速缓存）
// ============================================================

/** 按优先级探测默认 OpenCode 数据目录 */
function findDefaultDataDir() {
  const candidates = [];
  if (process.env.OPENCODE_DATA_DIR) {
    candidates.push(process.env.OPENCODE_DATA_DIR);
  }
  if (process.env.XDG_DATA_HOME) {
    candidates.push(path.join(process.env.XDG_DATA_HOME, 'opencode'));
  }
  candidates.push(path.join(os.homedir(), '.local', 'share', 'opencode'));
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'opencode'));
  }

  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'opencode.db'))) {
      return dir;
    }
  }
  return null;
}

/** 探测本机可用的 opencode-cli.exe（兼容 rune-opencode、ai.opencode.desktop 与 PATH） */
function findOpencodeCli() {
  if (process.platform !== 'win32') {
    try {
      const out = execFileSync('which', ['opencode'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out) return out.split(/\r?\n/)[0];
    } catch {
      return null;
    }
    return null;
  }

  const found = [];
  const appData = process.env.APPDATA;
  if (appData) {
    const cliRoots = [
      path.join(appData, 'rune-opencode', 'cli'),
      path.join(appData, 'ai.opencode.desktop', 'cli'),
    ];
    for (const root of cliRoots) {
      if (!fs.existsSync(root)) continue;
      try {
        for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const exePath = path.join(root, ent.name, 'opencode-cli.exe');
          if (fs.existsSync(exePath)) {
            const stat = fs.statSync(exePath);
            found.push({ path: exePath, mtime: stat.mtimeMs });
          }
        }
      } catch {
        // 忽略目录读取错误
      }
    }
  }

  found.sort((a, b) => b.mtime - a.mtime);
  if (found.length > 0) return found[0].path;

  for (const binName of ['opencode', 'opencode-cli']) {
    try {
      const out = execFileSync('where.exe', [binName], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out) return out.split(/\r?\n/)[0].trim();
    } catch {
      // 未在 PATH 中找到
    }
  }
  return null;
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

// 进程探测 3 秒 TTL 缓存，避免前端刷新频繁阻塞
const PROCESS_CACHE_TTL_MS = 3000;
let processCache = { at: 0, value: null };
let pendingProcessProbe = null;

/** 通过 tasklist 快速异步检测是否存在 OpenCode 相关进程（约 20ms） */
async function hasOpencodeProcessCandidate() {
  try {
    const { stdout } = await execFileAsync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      if (!line.startsWith('"')) continue;
      const endQuote = line.indexOf('"', 1);
      if (endQuote <= 1) continue;
      const imgName = line.slice(1, endQuote).toLowerCase();
      if (imgName.includes('opencode-cleaner') || imgName.includes('cleaner-core')) continue;
      if (imgName.includes('opencode') || imgName.includes('rune-opencode')) {
        return true;
      }
    }
    return false;
  } catch {
    // 若 tasklist 不可用，则保守回退至 CIM 探测
    return true;
  }
}

/** 异步检查当前运行中的 OpenCode 服务或桌面端进程（支持短期缓存） */
async function inspectRunningProcessesAsync(forceRefresh = false) {
  if (process.platform !== 'win32') {
    return { serviceProcs: [], guiOrInteractiveProcs: [] };
  }

  const now = Date.now();
  if (!forceRefresh && processCache.value && now - processCache.at < PROCESS_CACHE_TTL_MS) {
    return processCache.value;
  }
  if (!forceRefresh && pendingProcessProbe) {
    return pendingProcessProbe;
  }

  const probe = (async () => {
    const hasCandidate = await hasOpencodeProcessCandidate();
    if (!hasCandidate) {
      const empty = { serviceProcs: [], guiOrInteractiveProcs: [] };
      processCache = { at: Date.now(), value: empty };
      return empty;
    }

    const psScript = `
      $ErrorActionPreference = 'SilentlyContinue'
      Get-CimInstance Win32_Process |
        Where-Object { $_.Name -match 'opencode|rune-opencode' -or $_.CommandLine -match 'opencode-cli|ai\\.opencode\\.desktop|rune-opencode' } |
        Where-Object { $_.ProcessId -ne ${process.pid} -and $_.Name -notmatch 'powershell|pwsh|cmd' } |
        Select-Object ProcessId, Name, CommandLine |
        ConvertTo-Json -Compress
    `;
    let raw = '';
    try {
      const res = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
        encoding: 'utf8',
        timeout: 8000,
      });
      raw = res.stdout.trim();
    } catch {
      const empty = { serviceProcs: [], guiOrInteractiveProcs: [] };
      processCache = { at: Date.now(), value: empty };
      return empty;
    }

    if (!raw) {
      const empty = { serviceProcs: [], guiOrInteractiveProcs: [] };
      processCache = { at: Date.now(), value: empty };
      return empty;
    }

    let items = [];
    try {
      const parsed = JSON.parse(raw);
      items = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      const empty = { serviceProcs: [], guiOrInteractiveProcs: [] };
      processCache = { at: Date.now(), value: empty };
      return empty;
    }

    const serviceProcs = [];
    const guiOrInteractiveProcs = [];
    for (const p of items) {
      const name = String(p.Name || '');
      const cmd = String(p.CommandLine || '');
      const lowerName = name.toLowerCase();
      if (lowerName.includes('opencode-cleaner') || lowerName.includes('cleaner-core')) continue;

      if (lowerName === 'opencode-cli.exe' && /\bserve\s+--service\b/i.test(cmd)) {
        serviceProcs.push(p);
      } else if (lowerName === 'opencode-pty.exe') {
        serviceProcs.push(p);
      } else {
        guiOrInteractiveProcs.push(p);
      }
    }

    const result = { serviceProcs, guiOrInteractiveProcs };
    processCache = { at: Date.now(), value: result };
    return result;
  })();

  if (!forceRefresh) {
    pendingProcessProbe = probe;
  }
  try {
    return await probe;
  } finally {
    if (pendingProcessProbe === probe) {
      pendingProcessProbe = null;
    }
  }
}

/** 使进程探测缓存失效 */
function invalidateProcessCache() {
  processCache = { at: 0, value: null };
}

/** 调用 CLI 停止或启动后台服务 */
function runServiceCommand(cliPath, subcmd) {
  if (!cliPath) return false;
  try {
    execFileSync(cliPath, ['service', subcmd], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
    });
    invalidateProcessCache();
    return true;
  } catch {
    return false;
  }
}

/** 确保写入前数据库不被桌面端或后台服务占用（CLI 模式） */
async function ensureDatabaseUnlocked(env, ask) {
  if (!env.manageService) {
    console.log('\n[沙盒/自定义数据库模式] 跳过系统 OpenCode 服务启停。\n');
    return { serviceWasRunning: false };
  }

  let { serviceProcs, guiOrInteractiveProcs } = await inspectRunningProcessesAsync(true);
  let serviceWasRunning = false;

  if (serviceProcs.length > 0) {
    serviceWasRunning = true;
    console.log('\n正在停止 OpenCode 后台服务以释放数据库锁...');
    if (env.cliPath) {
      runServiceCommand(env.cliPath, 'stop');
      await new Promise((r) => setTimeout(r, 1200));
    } else {
      console.log('⚠️ 未找到 opencode-cli.exe，无法自动停止后台服务。');
    }
    ({ serviceProcs, guiOrInteractiveProcs } = await inspectRunningProcessesAsync(true));
  }

  while (serviceProcs.length > 0 || guiOrInteractiveProcs.length > 0) {
    console.log('\n⚠️ 检测到以下 OpenCode 进程仍在运行，可能锁定数据库：');
    for (const p of [...serviceProcs, ...guiOrInteractiveProcs]) {
      console.log(`   - [PID ${p.ProcessId}] ${p.Name}`);
    }
    console.log('为保护正在进行的对话不丢失，本工具不会强行终止您的桌面端窗口。');
    const ans = await ask('请先手动关闭 OpenCode 窗口/服务，然后输入 [R] 重新检测，或 [Q] 取消退出: ');
    if (ans.toLowerCase() === 'q') {
      throw new Error('USER_ABORTED_LOCK');
    }
    if (env.cliPath && serviceProcs.length > 0) {
      runServiceCommand(env.cliPath, 'stop');
      await new Promise((r) => setTimeout(r, 800));
    }
    ({ serviceProcs, guiOrInteractiveProcs } = await inspectRunningProcessesAsync(true));
  }

  return { serviceWasRunning };
}

// ============================================================
// 数据库只读扫描、孤儿诊断与二级会话下钻
// ============================================================

/** 扫描并汇总全局历史孤儿记录、无主内部缓存目录与日志体积 */
function scanOrphans(db, dataDir, snapshotMap) {
  const tables = getExistingTables(db);
  const aliveProjectIds = new Set(db.prepare('SELECT id FROM project').all().map((r) => r.id));
  const aliveProjectWorktrees = new Set();
  for (const r of db.prepare('SELECT id, worktree FROM project').all()) {
    if (r.id !== 'global' && r.worktree) {
      aliveProjectWorktrees.add(normalizePathKey(r.worktree));
    }
  }

  const aliveSids = new Set();
  const aliveSessionDirs = new Set();
  if (tables.has('session')) {
    for (const r of db.prepare('SELECT id, directory FROM session').all()) {
      aliveSids.add(r.id);
      if (r.directory) aliveSessionDirs.add(normalizePathKey(r.directory));
    }
  }
  if (tables.has('session_v2')) {
    for (const r of db.prepare('SELECT id, directory FROM session_v2').all()) {
      aliveSids.add(r.id);
      if (r.directory) aliveSessionDirs.add(normalizePathKey(r.directory));
    }
  }
  const aliveV2Sids = new Set(
    tables.has('session_v2') ? db.prepare('SELECT id FROM session_v2').all().map((r) => r.id) : []
  );

  // 1. 数据库孤儿记录统计
  let eventSeqCount = 0;
  if (tables.has('event_sequence')) {
    for (const r of db.prepare("SELECT aggregate_id FROM event_sequence WHERE aggregate_id LIKE 'ses_%'").all()) {
      if (!aliveSids.has(r.aggregate_id)) eventSeqCount++;
    }
  }

  let searchDocCount = 0;
  if (tables.has('session_search_document') && tables.has('session_v2')) {
    searchDocCount = db
      .prepare('SELECT COUNT(*) as c FROM session_search_document WHERE session_id NOT IN (SELECT id FROM session_v2)')
      .get().c;
  }

  let jobCount = 0;
  if (tables.has('job')) {
    for (const r of db.prepare('SELECT notification_id, session_id, child_session_id FROM job').all()) {
      const sDead = r.session_id && !aliveSids.has(r.session_id);
      const cDead = r.child_session_id && !aliveSids.has(r.child_session_id);
      if (sDead || (!r.session_id && cDead)) jobCount++;
    }
  }

  let artifactCount = 0;
  if (tables.has('artifact')) {
    for (const r of db.prepare('SELECT id, project_id, session_id FROM artifact').all()) {
      const projDead = r.project_id && !aliveProjectIds.has(r.project_id);
      const sessDead = r.session_id && !aliveSids.has(r.session_id);
      if (projDead || sessDead) artifactCount++;
    }
  }

  let automationCount = 0;
  if (tables.has('automation')) {
    for (const r of db.prepare('SELECT id, project_id, session_id FROM automation').all()) {
      const projDead = r.project_id && !aliveProjectIds.has(r.project_id);
      const sessDead = r.session_id && !aliveSids.has(r.session_id);
      if (projDead || sessDead) automationCount++;
    }
  }

  let replBlobCount = 0;
  let replBlobBytes = 0;
  if (tables.has('codemode_repl_blob') && tables.has('codemode_repl_blob_ref')) {
    const row = db
      .prepare(
        'SELECT COUNT(*) as c, COALESCE(SUM(bytes), 0) as b FROM codemode_repl_blob WHERE hash NOT IN (SELECT hash FROM codemode_repl_blob_ref)'
      )
      .get();
    replBlobCount = row.c;
    replBlobBytes = row.b;
  }

  let blobCount = 0;
  let blobBytes = 0;
  if (tables.has('blob') && tables.has('blob_ref')) {
    const row = db
      .prepare('SELECT COUNT(*) as c, COALESCE(SUM(bytes), 0) as b FROM blob WHERE hash NOT IN (SELECT hash FROM blob_ref)')
      .get();
    blobCount = row.c;
    blobBytes = row.b;
  }

  let blobV2Count = 0;
  let blobV2Bytes = 0;
  if (tables.has('blob_v2') && tables.has('blob_ref_v2')) {
    const row = db
      .prepare(
        tables.has('session_v2')
          ? 'SELECT COUNT(*) as c, COALESCE(SUM(bytes), 0) as b FROM blob_v2 WHERE id NOT IN (SELECT blob_id FROM blob_ref_v2) AND (session_id IS NULL OR session_id NOT IN (SELECT id FROM session_v2))'
          : 'SELECT COUNT(*) as c, COALESCE(SUM(bytes), 0) as b FROM blob_v2 WHERE id NOT IN (SELECT blob_id FROM blob_ref_v2)'
      )
      .get();
    blobV2Count = row.c;
    blobV2Bytes = row.b;
  }

  const dbTotalCount =
    eventSeqCount + searchDocCount + jobCount + artifactCount + automationCount + replBlobCount + blobCount + blobV2Count;
  const dbTotalBytes = replBlobBytes + blobBytes + blobV2Bytes;

  // 2. 磁盘无主快照（snapshot/<dead_project_id> 与 snapshot/global/<dead_worktree_hash>）
  const snapMap = snapshotMap || scanSnapshotMap(dataDir);
  const orphanSnapshots = [];
  for (const [pid, item] of snapMap.byProjectId.entries()) {
    if (!aliveProjectIds.has(pid)) {
      orphanSnapshots.push({
        kind: 'project',
        label: pid,
        dirPath: item.dirPath,
        bytes: item.bytes,
        files: item.files,
      });
    }
  }
  for (const item of snapMap.globalEntries) {
    // 仅对成功解析出 worktree 且没有任何存活项目或会话引用的快照标记为孤儿，避免误删
    if (item.wKey && !aliveProjectWorktrees.has(item.wKey) && !aliveSessionDirs.has(item.wKey)) {
      orphanSnapshots.push({
        kind: 'global',
        label: item.worktree,
        hash: item.name,
        dirPath: item.dirPath,
        bytes: item.bytes,
        files: item.files,
      });
    }
  }
  orphanSnapshots.sort((a, b) => b.bytes - a.bytes);
  const orphanSnapshotBytes = orphanSnapshots.reduce((s, x) => s + x.bytes, 0);

  // 3. 磁盘无主 shell/<project_id> 目录（跳过 global）
  const orphanShellDirs = [];
  const shellRoot = dataDir ? path.join(dataDir, 'shell') : '';
  if (shellRoot && fs.existsSync(shellRoot)) {
    try {
      for (const ent of fs.readdirSync(shellRoot, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name === 'global' || !isSafeEntryName(ent.name)) continue;
        if (!aliveProjectIds.has(ent.name)) {
          const full = path.join(shellRoot, ent.name);
          const stats = getDirStats(full);
          orphanShellDirs.push({
            id: ent.name,
            dirPath: full,
            bytes: stats.bytes,
            files: stats.files,
          });
        }
      }
    } catch {
      // 忽略目录读取错误
    }
  }
  orphanShellDirs.sort((a, b) => b.bytes - a.bytes);
  const orphanShellBytes = orphanShellDirs.reduce((s, x) => s + x.bytes, 0);

  // 4. 磁盘无主 storage/**/ses_*.json 文件
  const orphanStorageFiles = [];
  const storageRoot = dataDir ? path.join(dataDir, 'storage') : '';
  if (storageRoot && fs.existsSync(storageRoot)) {
    const stack = [storageRoot];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
        } else {
          const m = ent.name.match(/^(ses_[A-Za-z0-9_]+)\.json$/i);
          if (m && !aliveSids.has(m[1])) {
            let size = 0;
            try {
              size = fs.statSync(full).size;
            } catch {
              size = 0;
            }
            orphanStorageFiles.push({
              sessionId: m[1],
              filePath: full,
              bytes: size,
            });
          }
        }
      }
    }
  }
  const orphanStorageBytes = orphanStorageFiles.reduce((s, x) => s + x.bytes, 0);

  // 5. 运行日志（dataDir/log/*.log）
  const logFiles = [];
  const logRoot = dataDir ? path.join(dataDir, 'log') : '';
  if (logRoot && fs.existsSync(logRoot)) {
    try {
      for (const ent of fs.readdirSync(logRoot, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.log')) continue;
        const full = path.join(logRoot, ent.name);
        try {
          const st = fs.statSync(full);
          if (st.size > 0) {
            logFiles.push({ name: ent.name, filePath: full, bytes: st.size, mtime: st.mtimeMs });
          }
        } catch {
          // 忽略无法读取的文件
        }
      }
    } catch {
      // 忽略目录读取错误
    }
  }
  logFiles.sort((a, b) => b.bytes - a.bytes);
  const logTotalBytes = logFiles.reduce((s, x) => s + x.bytes, 0);

  return {
    db: {
      eventSeqCount,
      searchDocCount,
      jobCount,
      artifactCount,
      automationCount,
      replBlobCount,
      replBlobBytes,
      blobCount,
      blobBytes,
      blobV2Count,
      blobV2Bytes,
      totalCount: dbTotalCount,
      totalBytes: dbTotalBytes,
      aliveV2Count: aliveV2Sids.size,
    },
    snapshots: {
      count: orphanSnapshots.length,
      totalBytes: orphanSnapshotBytes,
      items: orphanSnapshots,
    },
    cache: {
      shellCount: orphanShellDirs.length,
      shellBytes: orphanShellBytes,
      shellItems: orphanShellDirs,
      storageCount: orphanStorageFiles.length,
      storageBytes: orphanStorageBytes,
      totalCount: orphanShellDirs.length + orphanStorageFiles.length,
      totalBytes: orphanShellBytes + orphanStorageBytes,
    },
    logs: {
      count: logFiles.length,
      totalBytes: logTotalBytes,
      items: logFiles,
    },
    summary: {
      totalItems: dbTotalCount + orphanSnapshots.length + orphanShellDirs.length + orphanStorageFiles.length,
      totalReclaimableBytes: dbTotalBytes + orphanSnapshotBytes + orphanShellBytes + orphanStorageBytes + logTotalBytes,
    },
  };
}

/** 执行主数据库扫描（A 区项目 + B 区 global 散落目录 + 快照反向映射 + 孤儿统计） */
function scanDatabase(dbPath, dataDir) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = getExistingTables(db);
    const pageSize = db.prepare('PRAGMA page_size').get().page_size;
    const pageCount = db.prepare('PRAGMA page_count').get().page_count;
    const freelistCount = db.prepare('PRAGMA freelist_count').get().freelist_count;
    const fileSize = fs.statSync(dbPath).size;

    // 合并 v1(session) 与 v2(session_v2) 会话表，准确去重
    const sessionMap = new Map();
    if (tables.has('session')) {
      for (const r of db.prepare('SELECT id, project_id, parent_id, directory, title, time_updated, time_archived FROM session').all()) {
        sessionMap.set(r.id, { ...r, inV1: true, inV2: false });
      }
    }
    if (tables.has('session_v2')) {
      for (const r of db.prepare('SELECT id, project_id, parent_id, directory, title, time_updated, time_archived FROM session_v2').all()) {
        const prev = sessionMap.get(r.id);
        if (prev) {
          sessionMap.set(r.id, {
            id: r.id,
            project_id: r.project_id || prev.project_id,
            parent_id: r.parent_id || prev.parent_id,
            directory: r.directory || prev.directory,
            title: r.title || prev.title,
            time_updated: Math.max(r.time_updated || 0, prev.time_updated || 0),
            time_archived: r.time_archived ?? prev.time_archived,
            inV1: true,
            inV2: true,
          });
        } else {
          sessionMap.set(r.id, { ...r, inV1: false, inV2: true });
        }
      }
    }

    const projectRows = db.prepare('SELECT * FROM project ORDER BY time_active DESC, time_updated DESC').all();
    const snapshotMap = scanSnapshotMap(dataDir);

    // 统计重复 worktree 路径与所有出现过的路径集合
    const worktreeCounts = new Map();
    const allPaths = [];
    for (const p of projectRows) {
      const k = normalizePathKey(p.worktree);
      worktreeCounts.set(k, (worktreeCounts.get(k) || 0) + 1);
      if (p.worktree) allPaths.push(p.worktree);
    }
    for (const s of sessionMap.values()) {
      if (s.directory) allPaths.push(s.directory);
    }

    // 统计 A 区（project 表）
    const aWorktreeSet = new Set();
    const projects = projectRows.map((p, idx) => {
      const wKey = normalizePathKey(p.worktree);
      if (p.id !== 'global' && wKey) aWorktreeSet.add(wKey);

      const sids = [];
      let v1 = 0;
      let v2 = 0;
      let lastSess = 0;
      const sessList = [];
      for (const s of sessionMap.values()) {
        if (s.project_id === p.id) {
          sids.push(s.id);
          sessList.push(s);
          if (s.inV1) v1++;
          if (s.inV2) v2++;
          if ((s.time_updated || 0) > lastSess) lastSess = s.time_updated || 0;
        }
      }
      sessList.sort((a, b) => (b.time_updated || 0) - (a.time_updated || 0));
      const titles = sessList
        .map((s) => s.title)
        .filter(Boolean)
        .slice(0, 3);

      const exists = p.worktree ? fs.existsSync(p.worktree) : false;
      const isGlobalBucket = p.id === 'global';

      // 计算真实快照占用：直连 snapshot/<id> + global 桶下反向映射的 worktree 快照
      let snapBytes = 0;
      let globalSnapBytes = 0;
      if (!isGlobalBucket) {
        const directSnap = snapshotMap.byProjectId.get(p.id);
        if (directSnap) snapBytes += directSnap.bytes;
        const mappedList = wKey ? snapshotMap.byWorktreeKey.get(wKey) : null;
        if (mappedList) {
          for (const item of mappedList) {
            globalSnapBytes += item.bytes;
            snapBytes += item.bytes;
          }
        }
      }

      const isProtectedCfg = isProtectedConfigPath(p.worktree);
      const isBroadSys = !isGlobalBucket && detectBroadSystemPath(p.worktree, allPaths);
      const isDuplicate = !isGlobalBucket && (worktreeCounts.get(wKey) || 0) > 1;

      const tags = [];
      if (isGlobalBucket) tags.push('内置global桶:不可删');
      if (isProtectedCfg) tags.push('全局配置:重启会重建');
      if (!exists) tags.push('幽灵:目录不存在');
      if (isBroadSys && !isProtectedCfg) tags.push('系统/父目录');
      if (!isGlobalBucket && sids.length === 0) tags.push('0会话');
      if (isDuplicate) tags.push('重复路径');
      if (globalSnapBytes > 0) tags.push('含global快照');
      if (p.time_archived) tags.push('已归档');

      return {
        code: `A${idx + 1}`,
        id: p.id,
        worktree: p.worktree,
        vcs: p.vcs || '-',
        exists,
        sids,
        sessCount: sids.length,
        v1,
        v2,
        titles,
        snapBytes,
        globalSnapBytes,
        lastTime: Math.max(p.time_active || 0, p.time_updated || 0, lastSess),
        isGlobalBucket,
        isProtectedCfg,
        isBroadSys,
        isDuplicate,
        tags,
      };
    });

    // 统计 B 区（global 会话桶按 directory 聚合）
    const bMap = new Map();
    for (const s of sessionMap.values()) {
      if (s.project_id !== 'global') continue;
      const dir = s.directory || '(空目录)';
      const dKey = normalizePathKey(dir);
      if (!bMap.has(dKey)) {
        bMap.set(dKey, {
          directory: dir,
          dKey,
          sids: [],
          v1: 0,
          v2: 0,
          lastTime: 0,
          titles: [],
        });
      }
      const g = bMap.get(dKey);
      g.sids.push(s.id);
      if (s.inV1) g.v1++;
      if (s.inV2) g.v2++;
      if ((s.time_updated || 0) > g.lastTime) g.lastTime = s.time_updated || 0;
      if (g.titles.length < 2 && s.title) g.titles.push(s.title);
    }

    const globalDirs = [...bMap.values()]
      .sort((a, b) => b.lastTime - a.lastTime)
      .map((g, idx) => {
        const exists = g.directory && g.directory !== '(空目录)' ? fs.existsSync(g.directory) : false;
        const isBroadSys = detectBroadSystemPath(g.directory, allPaths);
        const alsoInA = aWorktreeSet.has(g.dKey);
        let snapBytes = 0;
        const mappedList = g.dKey ? snapshotMap.byWorktreeKey.get(g.dKey) : null;
        if (mappedList) {
          for (const item of mappedList) snapBytes += item.bytes;
        }
        const tags = [];
        if (!exists) tags.push('幽灵:目录不存在');
        if (isBroadSys) tags.push('系统/父目录');
        if (alsoInA) tags.push('A区亦有独立项目');
        if (snapBytes > 0) tags.push('含global快照');

        return {
          code: `B${idx + 1}`,
          directory: g.directory,
          exists,
          sids: g.sids,
          sessCount: g.sids.length,
          v1: g.v1,
          v2: g.v2,
          snapBytes,
          lastTime: g.lastTime,
          titles: g.titles,
          isBroadSys,
          alsoInA,
          tags,
        };
      });

    const orphans = scanOrphans(db, dataDir, snapshotMap);

    return {
      dbInfo: {
        fileSize,
        pageSize,
        pageCount,
        freelistCount,
        freelistBytes: freelistCount * pageSize,
        uniqueSessions: sessionMap.size,
        snapshotTotalBytes: snapshotMap.totalBytes,
      },
      projects,
      globalDirs,
      orphans,
    };
  } finally {
    db.close();
  }
}

/**
 * 查询指定 A 区项目或 B 区 global 目录下的会话清单（二级下钻）
 * 仅在 SQL 层聚合 length(data)，不解析完整 JSON 正文，确保极速响应。
 */
function scanSessionsForTarget(dbPath, { scope, projectId, directory }) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = getExistingTables(db);
    const sessionMap = new Map();

    const mergeRow = (r, isV2) => {
      const prev = sessionMap.get(r.id);
      if (prev) {
        sessionMap.set(r.id, {
          id: r.id,
          parent_id: r.parent_id || prev.parent_id,
          title: r.title || prev.title || '',
          time_created: Math.min(r.time_created || prev.time_created || Infinity, prev.time_created || Infinity),
          time_updated: Math.max(r.time_updated || 0, prev.time_updated || 0),
          inV1: prev.inV1 || !isV2,
          inV2: prev.inV2 || isV2,
        });
      } else {
        sessionMap.set(r.id, {
          id: r.id,
          parent_id: r.parent_id || null,
          title: r.title || '',
          time_created: r.time_created || 0,
          time_updated: r.time_updated || 0,
          inV1: !isV2,
          inV2: isV2,
        });
      }
    };

    if (scope === 'A') {
      if (!projectId) throw new Error('缺少 projectId 参数');
      if (tables.has('session')) {
        for (const r of db.prepare('SELECT id, parent_id, title, time_created, time_updated FROM session WHERE project_id = ?').all(projectId)) {
          mergeRow(r, false);
        }
      }
      if (tables.has('session_v2')) {
        for (const r of db.prepare('SELECT id, parent_id, title, time_created, time_updated FROM session_v2 WHERE project_id = ?').all(projectId)) {
          mergeRow(r, true);
        }
      }
    } else if (scope === 'B') {
      const targetDir = directory === '(空目录)' ? '' : String(directory || '');
      if (tables.has('session')) {
        for (const r of db.prepare("SELECT id, parent_id, title, time_created, time_updated FROM session WHERE project_id = 'global' AND directory = ?").all(targetDir)) {
          mergeRow(r, false);
        }
      }
      if (tables.has('session_v2')) {
        for (const r of db.prepare("SELECT id, parent_id, title, time_created, time_updated FROM session_v2 WHERE project_id = 'global' AND directory = ?").all(targetDir)) {
          mergeRow(r, true);
        }
      }
    } else {
      throw new Error('非法的下钻范围 scope（仅支持 A 或 B）');
    }

    if (sessionMap.size === 0) {
      return { scope, projectId: projectId || null, directory: directory || null, totalSessions: 0, totalBytes: 0, roots: [] };
    }

    // 使用临时表聚合每条会话的消息数与字节占用，避免大量 IN (?) 参数上限
    const statMap = new Map();
    for (const sid of sessionMap.keys()) {
      statMap.set(sid, { msgCount: 0, estBytes: 0 });
    }
    const ensureStat = (sid) => {
      let s = statMap.get(sid);
      if (!s) {
        s = { msgCount: 0, estBytes: 0 };
        statMap.set(sid, s);
      }
      return s;
    };

    db.exec('DROP TABLE IF EXISTS temp._drill_sids; CREATE TEMP TABLE _drill_sids (id TEXT PRIMARY KEY);');
    const ins = db.prepare('INSERT OR IGNORE INTO _drill_sids (id) VALUES (?)');
    db.exec('BEGIN;');
    for (const sid of sessionMap.keys()) ins.run(sid);
    db.exec('COMMIT;');

    // 补充可能位于其它 project_id/directory 下的子会话，避免遗漏体积计算
    if (tables.has('session') || tables.has('session_v2')) {
      const unionParts = [];
      if (tables.has('session')) unionParts.push('SELECT s.id FROM session s JOIN desc d ON s.parent_id = d.id');
      if (tables.has('session_v2')) unionParts.push('SELECT s2.id FROM session_v2 s2 JOIN desc d ON s2.parent_id = d.id');
      db.exec(`
        WITH RECURSIVE desc(id) AS (
          SELECT id FROM _drill_sids
          UNION
          ${unionParts.join('\n UNION \n')}
        )
        INSERT OR IGNORE INTO _drill_sids SELECT id FROM desc;
      `);
    }

    if (tables.has('message')) {
      for (const r of db.prepare('SELECT session_id, COUNT(*) as c, COALESCE(SUM(length(data)), 0) as b FROM message WHERE session_id IN (SELECT id FROM _drill_sids) GROUP BY session_id').all()) {
        const st = ensureStat(r.session_id);
        st.msgCount += r.c;
        st.estBytes += r.b;
      }
    }
    if (tables.has('part')) {
      for (const r of db.prepare('SELECT session_id, COALESCE(SUM(length(data)), 0) as b FROM part WHERE session_id IN (SELECT id FROM _drill_sids) GROUP BY session_id').all()) {
        ensureStat(r.session_id).estBytes += r.b;
      }
    }
    if (tables.has('session_message')) {
      for (const r of db.prepare('SELECT session_id, COUNT(*) as c, COALESCE(SUM(length(data)), 0) as b FROM session_message WHERE session_id IN (SELECT id FROM _drill_sids) GROUP BY session_id').all()) {
        const st = ensureStat(r.session_id);
        st.msgCount += r.c;
        st.estBytes += r.b;
      }
    }
    if (tables.has('session_part')) {
      for (const r of db.prepare('SELECT session_id, COALESCE(SUM(length(data)), 0) as b FROM session_part WHERE session_id IN (SELECT id FROM _drill_sids) GROUP BY session_id').all()) {
        ensureStat(r.session_id).estBytes += r.b;
      }
    }

    // 补全未在 sessionMap 中的跨桶子会话节点（仅用于树形统计）
    const childrenByParent = new Map();
    const addChild = (pid, cid) => {
      if (!pid || pid === cid) return;
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(cid);
    };
    for (const s of sessionMap.values()) {
      addChild(s.parent_id, s.id);
    }

    const collectSubtree = (rootId) => {
      const visited = new Set([rootId]);
      const queue = [rootId];
      while (queue.length > 0) {
        const cur = queue.shift();
        const kids = childrenByParent.get(cur) || [];
        for (const k of kids) {
          if (!visited.has(k)) {
            visited.add(k);
            queue.push(k);
          }
        }
      }
      return [...visited];
    };

    const roots = [];
    for (const s of sessionMap.values()) {
      // 若 parent_id 不在当前列表中，则作为根会话展示
      if (s.parent_id && sessionMap.has(s.parent_id)) continue;
      const relatedSids = collectSubtree(s.id);
      let msgCount = 0;
      let estBytes = 0;
      let lastTime = s.time_updated || 0;
      for (const sid of relatedSids) {
        const st = statMap.get(sid);
        if (st) {
          msgCount += st.msgCount;
          estBytes += st.estBytes;
        }
        const node = sessionMap.get(sid);
        if (node && node.time_updated > lastTime) lastTime = node.time_updated;
      }
      const cleanTitle = String(s.title || '').trim();
      const isUntitled = !cleanTitle || /^New session/i.test(cleanTitle);
      roots.push({
        id: s.id,
        title: cleanTitle || '(无标题会话)',
        isUntitled,
        isEmpty: msgCount === 0,
        msgCount,
        childCount: Math.max(0, relatedSids.length - 1),
        estBytes,
        timeCreated: s.time_created === Infinity ? 0 : s.time_created,
        lastTime,
        inV1: s.inV1,
        inV2: s.inV2,
        relatedSids,
      });
    }

    roots.sort((a, b) => b.lastTime - a.lastTime);
    const totalBytes = roots.reduce((sum, r) => sum + r.estBytes, 0);

    return {
      scope,
      projectId: projectId || null,
      directory: directory || null,
      totalSessions: sessionMap.size,
      totalBytes,
      roots,
    };
  } finally {
    db.close();
  }
}

// ============================================================
// 控制台展示与输入解析
// ============================================================

function printScanReport(scan, dbPath) {
  const { dbInfo, projects, globalDirs, orphans } = scan;
  console.log('\n========================================================================');
  console.log(' OpenCode 本地便携清理工具 (只读扫描完成 | 硬锁定：绝不动本地代码目录)');
  console.log('========================================================================');
  console.log(`数据库路径 : ${dbPath}`);
  console.log(
    `数据库状态 : 文件 ${formatMB(dbInfo.fileSize)} | 空闲页(可压缩) ${formatMB(dbInfo.freelistBytes)} | 独立会话总数 ${dbInfo.uniqueSessions} | 快照总计 ${formatMB(dbInfo.snapshotTotalBytes || 0)}`
  );

  console.log('\n--- [区域 A] 独立项目表 (project 表，共 ' + projects.length + ' 条) ---');
  if (projects.length === 0) {
    console.log('  (无记录)');
  } else {
    for (const p of projects) {
      const tagStr = p.tags.length > 0 ? ` [${p.tags.join(' | ')}]` : '';
      const snapStr = p.snapBytes > 0 ? ` | 快照 ${formatMB(p.snapBytes)}` : '';
      console.log(
        `  ${p.code.padEnd(4)} | 会话:${String(p.sessCount).padStart(3)} (v1:${p.v1}/v2:${p.v2})${snapStr} | 活跃:${formatLocalTime(p.lastTime)} | ${p.worktree}${tagStr}`
      );
    }
  }

  console.log('\n--- [区域 B] global 桶散落目录 (按 directory 聚合，共 ' + globalDirs.length + ' 组) ---');
  if (globalDirs.length === 0) {
    console.log('  (无散落会话)');
  } else {
    for (const g of globalDirs) {
      const tagStr = g.tags.length > 0 ? ` [${g.tags.join(' | ')}]` : '';
      const snapStr = g.snapBytes > 0 ? ` | 快照 ${formatMB(g.snapBytes)}` : '';
      const titleStr = g.titles.length > 0 ? ` | 例: ${truncateText(g.titles.join(' / '), 42)}` : '';
      console.log(
        `  ${g.code.padEnd(4)} | 会话:${String(g.sessCount).padStart(3)} (v1:${g.v1}/v2:${g.v2})${snapStr} | 最近:${formatLocalTime(g.lastTime)} | ${g.directory}${tagStr}${titleStr}`
      );
    }
  }

  if (orphans) {
    console.log('\n--- [孤儿与日志体检] ---');
    console.log(
      `  DB 孤儿记录 : ${orphans.db.totalCount} 条 (event_sequence:${orphans.db.eventSeqCount}, search_doc:${orphans.db.searchDocCount}, repl_blob:${orphans.db.replBlobCount}, blob:${orphans.db.blobCount + orphans.db.blobV2Count}, job/art/auto:${orphans.db.jobCount + orphans.db.artifactCount + orphans.db.automationCount})`
    );
    console.log(
      `  无主快照目录: ${orphans.snapshots.count} 个 (${formatMB(orphans.snapshots.totalBytes)}) | 无主缓存: shell ${orphans.cache.shellCount} 个 / storage ${orphans.cache.storageCount} 个 | 运行日志: ${formatMB(orphans.logs.totalBytes)}`
    );
  }
  console.log('------------------------------------------------------------------------');
}

/** 解析用户输入的选择指令（支持 A1, B1-B5, ghost, empty, sys, gc, vacuum, rescan, q） */
function parseSelection(input, scan) {
  const raw = input.trim();
  if (!raw) return { action: 'empty_input' };
  const lower = raw.toLowerCase();

  if (lower === 'q' || lower === 'quit' || lower === 'exit') return { action: 'quit' };
  if (lower === 'rescan' || lower === 'r') return { action: 'rescan' };
  if (lower === 'vacuum' || lower === 'v') return { action: 'vacuum_only' };
  if (lower === 'gc') return { action: 'gc' };

  const aMap = new Map(scan.projects.map((p) => [p.code.toUpperCase(), p]));
  const bMap = new Map(scan.globalDirs.map((g) => [g.code.toUpperCase(), g]));
  const selectedA = new Map();
  const selectedB = new Map();
  const warnings = [];

  const tokens = raw.split(/[\s,，;；]+/).filter(Boolean);
  for (const tok of tokens) {
    const t = tok.toLowerCase();
    if (t === 'ghost') {
      for (const p of scan.projects) {
        if (!p.isGlobalBucket && !p.exists) selectedA.set(p.code, p);
      }
      for (const g of scan.globalDirs) {
        if (!g.exists) selectedB.set(g.code, g);
      }
      continue;
    }
    if (t === 'empty') {
      for (const p of scan.projects) {
        if (!p.isGlobalBucket && !p.isProtectedCfg && p.sessCount === 0) selectedA.set(p.code, p);
      }
      continue;
    }
    if (t === 'sys') {
      for (const p of scan.projects) {
        if (!p.isGlobalBucket && !p.isProtectedCfg && p.isBroadSys) selectedA.set(p.code, p);
      }
      for (const g of scan.globalDirs) {
        if (g.isBroadSys) selectedB.set(g.code, g);
      }
      continue;
    }

    // 匹配区间 A1-A5 / B2～B8
    const rangeMatch = tok.match(/^([ab])(\d+)\s*[-～~]\s*([ab])?(\d+)$/i);
    if (rangeMatch) {
      const prefix = rangeMatch[1].toUpperCase();
      const prefix2 = (rangeMatch[3] || prefix).toUpperCase();
      const start = parseInt(rangeMatch[2], 10);
      const end = parseInt(rangeMatch[4], 10);
      if (prefix !== prefix2 || start > end) {
        warnings.push(`无效区间: ${tok}`);
        continue;
      }
      for (let n = start; n <= end; n++) {
        const code = `${prefix}${n}`;
        if (prefix === 'A' && aMap.has(code)) {
          const item = aMap.get(code);
          if (item.isGlobalBucket) {
            warnings.push(`${code} 为内置 global 桶不可直接删除，请在 B 区选择具体目录`);
          } else {
            selectedA.set(code, item);
          }
        } else if (prefix === 'B' && bMap.has(code)) {
          selectedB.set(code, bMap.get(code));
        } else {
          warnings.push(`编号不存在: ${code}`);
        }
      }
      continue;
    }

    // 匹配单个编号 A1 / B3
    const singleMatch = tok.match(/^([ab])(\d+)$/i);
    if (singleMatch) {
      const code = `${singleMatch[1].toUpperCase()}${parseInt(singleMatch[2], 10)}`;
      if (code.startsWith('A') && aMap.has(code)) {
        const item = aMap.get(code);
        if (item.isGlobalBucket) {
          warnings.push(`${code} 为内置 global 桶不可直接删除，请在 B 区选择具体目录`);
        } else {
          selectedA.set(code, item);
        }
      } else if (code.startsWith('B') && bMap.has(code)) {
        selectedB.set(code, bMap.get(code));
      } else {
        warnings.push(`编号不存在: ${code}`);
      }
      continue;
    }

    warnings.push(`无法识别的指令: ${tok}`);
  }

  return {
    action: 'delete',
    selectedA: [...selectedA.values()],
    selectedB: [...selectedB.values()],
    warnings,
  };
}

// ============================================================
// 备份、事务删除（TEMP TABLE）与孤儿 GC 引擎
// ============================================================

function formatBackupStamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 通用滚动备份实现（支持常规备份与恢复前后悔药快照独立配额） */
function createBackupWithPrefix(dbPath, baseDir, prefix, keepCount) {
  const backupDir = path.join(baseDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });

  const stamp = formatBackupStamp();
  let backupPath = path.join(backupDir, `${prefix}_${stamp}.db`);
  // 防止同一秒内连续触发产生同名覆盖
  if (fs.existsSync(backupPath)) {
    const ms = String(Date.now() % 1000).padStart(3, '0');
    backupPath = path.join(backupDir, `${prefix}_${stamp}_${ms}.db`);
  }

  const escaped = backupPath.replace(/'/g, "''");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`VACUUM INTO '${escaped}';`);
  } finally {
    db.close();
  }

  // 校验备份完整性
  const checkDb = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const res = checkDb.prepare('PRAGMA integrity_check').get();
    if (!res || res.integrity_check !== 'ok') {
      throw new Error('备份数据库完整性校验未通过，已中止后续操作！');
    }
  } finally {
    checkDb.close();
  }

  // 仅清理同前缀的历史备份，互不挤占配额
  const prefixRe = new RegExp(`^${prefix}_.*\\.db$`, 'i');
  const backups = fs
    .readdirSync(backupDir)
    .filter((f) => prefixRe.test(f))
    .map((f) => {
      const full = path.join(backupDir, f);
      return { full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  for (const old of backups.slice(keepCount)) {
    try {
      fs.unlinkSync(old.full);
    } catch {
      // 忽略旧备份删除失败
    }
  }

  return backupPath;
}

/** 在便携文件夹 ./backups/ 下使用 VACUUM INTO 备份并滚动保留最近 5 份 */
function createRollingBackup(dbPath, baseDir) {
  return createBackupWithPrefix(dbPath, baseDir, 'opencode_backup', 5);
}

/** 在恢复备份前自动创建后悔药快照（独立保留最近 2 份） */
function createPreRestoreBackup(dbPath, baseDir) {
  return createBackupWithPrefix(dbPath, baseDir, 'opencode_pre_restore', 2);
}

/** 使用 SQLite TEMP TABLE 批量插入并递归扩展全部子任务会话 ID（无参数数量上限） */
function populateTargetSessionTable(db, tables, seedSids, aIds, bDirs) {
  db.exec(`
    DROP TABLE IF EXISTS temp._target_sids;
    CREATE TEMP TABLE _target_sids (id TEXT PRIMARY KEY);
    DROP TABLE IF EXISTS temp._target_pids;
    CREATE TEMP TABLE _target_pids (id TEXT PRIMARY KEY);
  `);

  const insPid = db.prepare('INSERT OR IGNORE INTO _target_pids (id) VALUES (?)');
  for (const pid of aIds) {
    if (pid && pid !== 'global') insPid.run(pid);
  }

  const insSid = db.prepare('INSERT OR IGNORE INTO _target_sids (id) VALUES (?)');
  for (const sid of seedSids) {
    if (sid) insSid.run(sid);
  }

  if (aIds.length > 0) {
    if (tables.has('session')) {
      db.exec('INSERT OR IGNORE INTO _target_sids (id) SELECT id FROM session WHERE project_id IN (SELECT id FROM _target_pids);');
    }
    if (tables.has('session_v2')) {
      db.exec('INSERT OR IGNORE INTO _target_sids (id) SELECT id FROM session_v2 WHERE project_id IN (SELECT id FROM _target_pids);');
    }
  }

  if (bDirs.length > 0) {
    db.exec('DROP TABLE IF EXISTS temp._target_bdirs; CREATE TEMP TABLE _target_bdirs (directory TEXT PRIMARY KEY);');
    const insDir = db.prepare('INSERT OR IGNORE INTO _target_bdirs (directory) VALUES (?)');
    for (const d of bDirs) {
      insDir.run(d === '(空目录)' ? '' : d);
    }
    if (tables.has('session')) {
      db.exec("INSERT OR IGNORE INTO _target_sids (id) SELECT id FROM session WHERE project_id = 'global' AND directory IN (SELECT directory FROM _target_bdirs);");
    }
    if (tables.has('session_v2')) {
      db.exec("INSERT OR IGNORE INTO _target_sids (id) SELECT id FROM session_v2 WHERE project_id = 'global' AND directory IN (SELECT directory FROM _target_bdirs);");
    }
  }

  // 递归收集所有多层 parent_id 子任务会话
  const unionParts = [];
  if (tables.has('session')) {
    unionParts.push('SELECT s.id FROM session s JOIN descendants d ON s.parent_id = d.id');
  }
  if (tables.has('session_v2')) {
    unionParts.push('SELECT s2.id FROM session_v2 s2 JOIN descendants d ON s2.parent_id = d.id');
  }
  if (unionParts.length > 0) {
    db.exec(`
      WITH RECURSIVE descendants(id) AS (
        SELECT id FROM _target_sids
        UNION
        ${unionParts.join('\n UNION \n')}
      )
      INSERT OR IGNORE INTO _target_sids (id) SELECT id FROM descendants;
    `);
  }

  return db.prepare('SELECT id FROM _target_sids').all().map((r) => r.id);
}

/**
 * 清理已被移除引用且不再属于任何存活项目或会话的 snapshot/global/<hash> 目录
 * 仅在 candidateWorktreeKeys 范围内检查，避免误动无关项。
 */
function pruneUnreferencedGlobalSnapshots(dbPath, dataDir, candidateWorktreeKeys) {
  if (!candidateWorktreeKeys || candidateWorktreeKeys.size === 0) return 0;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const aliveWorktrees = new Set();
  const aliveSessionDirs = new Set();
  try {
    const tables = getExistingTables(db);
    for (const r of db.prepare("SELECT worktree FROM project WHERE id <> 'global'").all()) {
      if (r.worktree) aliveWorktrees.add(normalizePathKey(r.worktree));
    }
    if (tables.has('session')) {
      for (const r of db.prepare('SELECT DISTINCT directory FROM session').all()) {
        if (r.directory) aliveSessionDirs.add(normalizePathKey(r.directory));
      }
    }
    if (tables.has('session_v2')) {
      for (const r of db.prepare('SELECT DISTINCT directory FROM session_v2').all()) {
        if (r.directory) aliveSessionDirs.add(normalizePathKey(r.directory));
      }
    }
  } finally {
    db.close();
  }

  const snapMap = scanSnapshotMap(dataDir);
  let removed = 0;
  for (const wKey of candidateWorktreeKeys) {
    if (!wKey || aliveWorktrees.has(wKey) || aliveSessionDirs.has(wKey)) continue;
    const entries = snapMap.byWorktreeKey.get(wKey) || [];
    for (const item of entries) {
      if (safeRemoveDir(snapMap.snapRoot, item.dirPath)) {
        removed++;
      }
    }
  }
  return removed;
}

/**
 * 执行数据库事务删除与 OpenCode 内部缓存清理（绝不动本地工作区）
 * 支持项目级、global 目录级与单会话级（extraSessionIds）精准清理。
 */
function executeCleanup(dbPath, dataDir, selectedA = [], selectedB = [], extraSessionIds = []) {
  const aIds = (selectedA || []).map((p) => (typeof p === 'string' ? p : p.id)).filter((id) => id && id !== 'global');
  const bDirs = (selectedB || []).map((g) => (typeof g === 'string' ? g : g.directory)).filter((d) => d !== undefined && d !== null);
  const seedSids = (extraSessionIds || []).filter(Boolean);

  // 记录待清理前涉及的 worktree / directory key，用于事务成功后安全回收 snapshot/global/<hash>
  const candidateWorktreeKeys = new Set();
  for (const p of selectedA || []) {
    if (p && p.worktree) candidateWorktreeKeys.add(normalizePathKey(p.worktree));
  }
  for (const d of bDirs) {
    if (d && d !== '(空目录)') candidateWorktreeKeys.add(normalizePathKey(d));
  }

  const db = new DatabaseSync(dbPath);
  let deletedProjectCount = 0;
  let deletedSids = [];
  const stats = { s1: 0, s2: 0, sm: 0, es: 0, job: 0, artifact: 0, automation: 0, blobs: 0 };

  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('BEGIN IMMEDIATE;');
  try {
    const tables = getExistingTables(db);

    // 补充数据库中待删项目/会话关联的路径 key（兼容仅传 ID 或单会话清理）
    if (aIds.length > 0) {
      const ph = aIds.map(() => '?').join(',');
      for (const r of db.prepare(`SELECT worktree FROM project WHERE id IN (${ph})`).all(...aIds)) {
        if (r.worktree) candidateWorktreeKeys.add(normalizePathKey(r.worktree));
      }
    }

    deletedSids = populateTargetSessionTable(db, tables, seedSids, aIds, bDirs);

    if (deletedSids.length > 0) {
      if (tables.has('session')) {
        for (const r of db.prepare('SELECT DISTINCT directory FROM session WHERE id IN (SELECT id FROM _target_sids)').all()) {
          if (r.directory) candidateWorktreeKeys.add(normalizePathKey(r.directory));
        }
      }
      if (tables.has('session_v2')) {
        for (const r of db.prepare('SELECT DISTINCT directory FROM session_v2 WHERE id IN (SELECT id FROM _target_sids)').all()) {
          if (r.directory) candidateWorktreeKeys.add(normalizePathKey(r.directory));
        }
      }

      // 删除无外键约束的关联任务/产物/自动化记录
      if (tables.has('job')) {
        stats.job += db
          .prepare('DELETE FROM job WHERE session_id IN (SELECT id FROM _target_sids) OR child_session_id IN (SELECT id FROM _target_sids)')
          .run().changes;
      }
      if (tables.has('artifact')) {
        stats.artifact += db.prepare('DELETE FROM artifact WHERE session_id IN (SELECT id FROM _target_sids)').run().changes;
      }
      if (tables.has('automation')) {
        stats.automation += db.prepare('DELETE FROM automation WHERE session_id IN (SELECT id FROM _target_sids)').run().changes;
      }

      if (tables.has('session_message')) {
        stats.sm = db.prepare('DELETE FROM session_message WHERE session_id IN (SELECT id FROM _target_sids)').run().changes;
      }
      if (tables.has('session_v2')) {
        stats.s2 = db.prepare('DELETE FROM session_v2 WHERE id IN (SELECT id FROM _target_sids)').run().changes;
      }
      if (tables.has('session')) {
        stats.s1 = db.prepare('DELETE FROM session WHERE id IN (SELECT id FROM _target_sids)').run().changes;
      }
      if (tables.has('event_sequence')) {
        stats.es += db.prepare('DELETE FROM event_sequence WHERE aggregate_id IN (SELECT id FROM _target_sids)').run().changes;
      }

      // 断言目标会话与搜索文档彻底清零
      const rem1 = tables.has('session')
        ? db.prepare('SELECT COUNT(*) as c FROM session WHERE id IN (SELECT id FROM _target_sids)').get().c
        : 0;
      const rem2 = tables.has('session_v2')
        ? db.prepare('SELECT COUNT(*) as c FROM session_v2 WHERE id IN (SELECT id FROM _target_sids)').get().c
        : 0;
      const remDoc = tables.has('session_search_document')
        ? db.prepare('SELECT COUNT(*) as c FROM session_search_document WHERE session_id IN (SELECT id FROM _target_sids)').get().c
        : 0;
      if (rem1 !== 0 || rem2 !== 0 || remDoc !== 0) {
        throw new Error(`删除断言失败：仍有残留会话数据 (s1=${rem1}, s2=${rem2}, doc=${remDoc})`);
      }
    }

    if (aIds.length > 0) {
      if (tables.has('artifact')) {
        stats.artifact += db.prepare('DELETE FROM artifact WHERE project_id IN (SELECT id FROM _target_pids)').run().changes;
      }
      if (tables.has('automation')) {
        stats.automation += db.prepare('DELETE FROM automation WHERE project_id IN (SELECT id FROM _target_pids)').run().changes;
      }
      if (tables.has('event_sequence')) {
        stats.es += db.prepare('DELETE FROM event_sequence WHERE aggregate_id IN (SELECT id FROM _target_pids)').run().changes;
      }

      deletedProjectCount = db.prepare('DELETE FROM project WHERE id IN (SELECT id FROM _target_pids)').run().changes;
      const remP = db.prepare('SELECT COUNT(*) as c FROM project WHERE id IN (SELECT id FROM _target_pids)').get().c;
      if (remP !== 0) {
        throw new Error(`删除断言失败：仍有 ${remP} 条 project 记录未删除`);
      }
    }

    // 顺带回收因本次删除而引用归零的 Blob 记录
    if (tables.has('codemode_repl_blob') && tables.has('codemode_repl_blob_ref')) {
      stats.blobs += db
        .prepare('DELETE FROM codemode_repl_blob WHERE hash NOT IN (SELECT hash FROM codemode_repl_blob_ref)')
        .run().changes;
    }
    if (tables.has('blob') && tables.has('blob_ref')) {
      stats.blobs += db.prepare('DELETE FROM blob WHERE hash NOT IN (SELECT hash FROM blob_ref)').run().changes;
    }
    if (tables.has('blob_v2') && tables.has('blob_ref_v2')) {
      stats.blobs += db
        .prepare(
          tables.has('session_v2')
            ? 'DELETE FROM blob_v2 WHERE id NOT IN (SELECT blob_id FROM blob_ref_v2) AND (session_id IS NULL OR session_id NOT IN (SELECT id FROM session_v2))'
            : 'DELETE FROM blob_v2 WHERE id NOT IN (SELECT blob_id FROM blob_ref_v2)'
        )
        .run().changes;
    }

    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    db.close();
    throw err;
  }
  db.close();

  // 仅清理 OpenCode dataDir 内部的 snapshot、shell 与 storage 缓存，严禁触碰任何本地代码目录
  let removedSnapDirs = 0;
  const snapRoot = path.resolve(dataDir, 'snapshot');
  for (const pid of aIds) {
    if (!isSafeEntryName(pid)) continue;
    const snapTarget = path.resolve(snapRoot, pid);
    if (safeRemoveDir(snapRoot, snapTarget)) {
      removedSnapDirs++;
    }
  }
  removedSnapDirs += pruneUnreferencedGlobalSnapshots(dbPath, dataDir, candidateWorktreeKeys);

  let removedShellDirs = 0;
  const shellRoot = path.resolve(dataDir, 'shell');
  for (const pid of aIds) {
    if (!isSafeEntryName(pid) || pid === 'global') continue;
    const shellTarget = path.resolve(shellRoot, pid);
    if (safeRemoveDir(shellRoot, shellTarget)) {
      removedShellDirs++;
    }
  }

  let removedStorageFiles = 0;
  const storageRoot = path.resolve(dataDir, 'storage');
  if (deletedSids.length > 0 && fs.existsSync(storageRoot)) {
    const sidSet = new Set(deletedSids);
    const stack = [storageRoot];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
        } else if (sidSet.has(ent.name.replace(/\.json$/i, '')) && isSafeSubPath(storageRoot, full)) {
          fs.unlinkSync(full);
          removedStorageFiles++;
        }
      }
    }
  }

  return {
    deletedProjectCount,
    deletedUniqueSessions: deletedSids.length,
    ...stats,
    removedSnapDirs,
    removedShellDirs,
    removedStorageFiles,
  };
}

/**
 * 执行全局历史孤儿垃圾回收与运行日志截断
 * opts: { cleanDbOrphans, cleanSnapshots, cleanCache, truncateLogs, autoVacuum }
 */
function executeOrphanGc(dbPath, dataDir, opts = {}) {
  const {
    cleanDbOrphans = true,
    cleanSnapshots = true,
    cleanCache = true,
    truncateLogs = false,
    autoVacuum = false,
  } = opts;

  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  let report;
  try {
    report = scanOrphans(readDb, dataDir);
  } finally {
    readDb.close();
  }

  const res = {
    deletedEventSeq: 0,
    deletedSearchDocs: 0,
    deletedJobs: 0,
    deletedArtifacts: 0,
    deletedAutomations: 0,
    deletedBlobs: 0,
    removedSnapDirs: 0,
    removedShellDirs: 0,
    removedStorageFiles: 0,
    truncatedLogs: 0,
    skippedLogs: 0,
    reclaimedDiskBytes: 0,
    vacuumRes: null,
  };

  if (cleanDbOrphans) {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('BEGIN IMMEDIATE;');
    try {
      const tables = getExistingTables(db);
      const aliveProjIds = new Set(db.prepare('SELECT id FROM project').all().map((r) => r.id));
      const aliveSids = new Set();
      if (tables.has('session')) {
        for (const r of db.prepare('SELECT id FROM session').all()) aliveSids.add(r.id);
      }
      if (tables.has('session_v2')) {
        for (const r of db.prepare('SELECT id FROM session_v2').all()) aliveSids.add(r.id);
      }

      if (tables.has('session_search_document') && tables.has('session_v2')) {
        const orphanDocs = db
          .prepare('SELECT id FROM session_search_document WHERE session_id NOT IN (SELECT id FROM session_v2)')
          .all();
        if (orphanDocs.length > 0) {
          const delFts = tables.has('session_search') ? db.prepare('DELETE FROM session_search WHERE rowid = ?') : null;
          const delDoc = db.prepare('DELETE FROM session_search_document WHERE id = ?');
          for (const d of orphanDocs) {
            if (delFts) delFts.run(d.id);
            res.deletedSearchDocs += delDoc.run(d.id).changes;
          }
        }
      }

      if (tables.has('event_sequence')) {
        const delEs = db.prepare('DELETE FROM event_sequence WHERE aggregate_id = ?');
        for (const r of db.prepare("SELECT aggregate_id FROM event_sequence WHERE aggregate_id LIKE 'ses_%'").all()) {
          if (!aliveSids.has(r.aggregate_id)) {
            res.deletedEventSeq += delEs.run(r.aggregate_id).changes;
          }
        }
      }

      if (tables.has('job')) {
        const delJob = db.prepare('DELETE FROM job WHERE notification_id = ?');
        for (const r of db.prepare('SELECT notification_id, session_id, child_session_id FROM job').all()) {
          const sDead = r.session_id && !aliveSids.has(r.session_id);
          const cDead = r.child_session_id && !aliveSids.has(r.child_session_id);
          if (sDead || (!r.session_id && cDead)) {
            res.deletedJobs += delJob.run(r.notification_id).changes;
          }
        }
      }

      if (tables.has('artifact')) {
        const delArt = db.prepare('DELETE FROM artifact WHERE id = ?');
        for (const r of db.prepare('SELECT id, project_id, session_id FROM artifact').all()) {
          if ((r.project_id && !aliveProjIds.has(r.project_id)) || (r.session_id && !aliveSids.has(r.session_id))) {
            res.deletedArtifacts += delArt.run(r.id).changes;
          }
        }
      }

      if (tables.has('automation')) {
        const delAuto = db.prepare('DELETE FROM automation WHERE id = ?');
        for (const r of db.prepare('SELECT id, project_id, session_id FROM automation').all()) {
          if ((r.project_id && !aliveProjIds.has(r.project_id)) || (r.session_id && !aliveSids.has(r.session_id))) {
            res.deletedAutomations += delAuto.run(r.id).changes;
          }
        }
      }

      if (tables.has('codemode_repl_blob') && tables.has('codemode_repl_blob_ref')) {
        res.deletedBlobs += db
          .prepare('DELETE FROM codemode_repl_blob WHERE hash NOT IN (SELECT hash FROM codemode_repl_blob_ref)')
          .run().changes;
      }
      if (tables.has('blob') && tables.has('blob_ref')) {
        res.deletedBlobs += db.prepare('DELETE FROM blob WHERE hash NOT IN (SELECT hash FROM blob_ref)').run().changes;
      }
      if (tables.has('blob_v2') && tables.has('blob_ref_v2')) {
        res.deletedBlobs += db
          .prepare(
            tables.has('session_v2')
              ? 'DELETE FROM blob_v2 WHERE id NOT IN (SELECT blob_id FROM blob_ref_v2) AND (session_id IS NULL OR session_id NOT IN (SELECT id FROM session_v2))'
              : 'DELETE FROM blob_v2 WHERE id NOT IN (SELECT blob_id FROM blob_ref_v2)'
          )
          .run().changes;
      }

      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      db.close();
      throw err;
    }
    db.close();
  }

  if (cleanSnapshots) {
    const snapRoot = path.resolve(dataDir, 'snapshot');
    for (const item of report.snapshots.items) {
      if (safeRemoveDir(snapRoot, item.dirPath)) {
        res.removedSnapDirs++;
        res.reclaimedDiskBytes += item.bytes;
      }
    }
  }

  if (cleanCache) {
    const shellRoot = path.resolve(dataDir, 'shell');
    for (const item of report.cache.shellItems) {
      if (safeRemoveDir(shellRoot, item.dirPath)) {
        res.removedShellDirs++;
        res.reclaimedDiskBytes += item.bytes;
      }
    }
    const storageRoot = path.resolve(dataDir, 'storage');
    if (fs.existsSync(storageRoot)) {
      const checkDb = new DatabaseSync(dbPath, { readOnly: true });
      const aliveSids = new Set();
      try {
        const tables = getExistingTables(checkDb);
        if (tables.has('session')) {
          for (const r of checkDb.prepare('SELECT id FROM session').all()) aliveSids.add(r.id);
        }
        if (tables.has('session_v2')) {
          for (const r of checkDb.prepare('SELECT id FROM session_v2').all()) aliveSids.add(r.id);
        }
      } finally {
        checkDb.close();
      }
      const stack = [storageRoot];
      while (stack.length > 0) {
        const cur = stack.pop();
        let entries = [];
        try {
          entries = fs.readdirSync(cur, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of entries) {
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) {
            stack.push(full);
          } else {
            const m = ent.name.match(/^(ses_[A-Za-z0-9_]+)\.json$/i);
            if (m && !aliveSids.has(m[1]) && isSafeSubPath(storageRoot, full)) {
              try {
                const sz = fs.statSync(full).size;
                fs.unlinkSync(full);
                res.removedStorageFiles++;
                res.reclaimedDiskBytes += sz;
              } catch {
                // 忽略瞬态文件错误
              }
            }
          }
        }
      }
    }
  }

  if (truncateLogs) {
    const logRoot = path.resolve(dataDir, 'log');
    for (const log of report.logs.items) {
      if (!isSafeSubPath(logRoot, log.filePath)) continue;
      try {
        fs.truncateSync(log.filePath, 0);
        res.truncatedLogs++;
        res.reclaimedDiskBytes += log.bytes;
      } catch {
        res.skippedLogs++;
      }
    }
  }

  if (autoVacuum) {
    res.vacuumRes = runVacuumAndCheck(dbPath);
  }

  return res;
}

/** 合并 WAL 并执行 VACUUM，返回压缩前后体积 */
function runVacuumAndCheck(dbPath) {
  const before = fs.statSync(dbPath).size;
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    db.exec('VACUUM;');
    const chk = db.prepare('PRAGMA integrity_check').get();
    if (!chk || chk.integrity_check !== 'ok') {
      throw new Error('VACUUM 后完整性校验失败');
    }
  } finally {
    db.close();
  }
  const after = fs.statSync(dbPath).size;
  return { before, after, saved: before - after };
}

/** 获取空闲页占用字节数并校验完整性 */
function checkDbHealth(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const chk = db.prepare('PRAGMA integrity_check').get();
    const ps = db.prepare('PRAGMA page_size').get().page_size;
    const fc = db.prepare('PRAGMA freelist_count').get().freelist_count;
    return { ok: chk && chk.integrity_check === 'ok', freelistBytes: ps * fc };
  } finally {
    db.close();
  }
}

/** 列出 ./backups/ 下的历史备份与恢复前自动快照 */
function listBackups(baseDir) {
  const backupDir = path.join(baseDir, 'backups');
  if (!fs.existsSync(backupDir)) return [];
  return fs
    .readdirSync(backupDir)
    .filter((f) => /^opencode_(backup|pre_restore)_.*\.db$/i.test(f))
    .map((f) => {
      const full = path.join(backupDir, f);
      const st = fs.statSync(full);
      return {
        name: f,
        path: full,
        size: st.size,
        mtime: st.mtimeMs,
        isPreRestore: /^opencode_pre_restore_/i.test(f),
      };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

/** 从指定备份恢复数据库（先校验备份完整性，再自动保存当前库后悔药快照，最后覆盖原库并清理 WAL/SHM） */
function restoreBackupFile(dbPath, baseDir, backupName) {
  if (!isSafeEntryName(backupName)) {
    throw new Error('非法的备份文件名');
  }
  const backupDir = path.resolve(baseDir, 'backups');
  const backupPath = path.resolve(backupDir, backupName);
  if (!isSafeSubPath(backupDir, backupPath) || !fs.existsSync(backupPath)) {
    throw new Error('指定的备份文件不存在');
  }
  const checkDb = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const res = checkDb.prepare('PRAGMA integrity_check').get();
    if (!res || res.integrity_check !== 'ok') {
      throw new Error('该备份文件完整性校验未通过，已拒绝恢复');
    }
  } finally {
    checkDb.close();
  }

  let preRestoreBackup = null;
  if (fs.existsSync(dbPath)) {
    preRestoreBackup = createPreRestoreBackup(dbPath, baseDir);
  }

  for (const suffix of ['-wal', '-shm']) {
    const aux = dbPath + suffix;
    if (fs.existsSync(aux)) fs.unlinkSync(aux);
  }
  fs.copyFileSync(backupPath, dbPath);
  return { preRestoreBackup };
}

/** GUI 模式下非阻塞检测并停服，若存在桌面端占锁则返回进程列表 */
async function tryUnlockForGui(env) {
  if (!env.manageService) {
    return { locked: false, serviceWasRunning: false, processes: [] };
  }
  let { serviceProcs, guiOrInteractiveProcs } = await inspectRunningProcessesAsync(true);
  let serviceWasRunning = false;
  if (serviceProcs.length > 0) {
    serviceWasRunning = true;
    if (env.cliPath) {
      runServiceCommand(env.cliPath, 'stop');
      await new Promise((r) => setTimeout(r, 1200));
    }
    ({ serviceProcs, guiOrInteractiveProcs } = await inspectRunningProcessesAsync(true));
  }
  const remaining = [...serviceProcs, ...guiOrInteractiveProcs];
  if (remaining.length > 0) {
    return {
      locked: true,
      serviceWasRunning,
      processes: remaining.map((p) => ({ pid: p.ProcessId, name: p.Name })),
    };
  }
  return { locked: false, serviceWasRunning, processes: [] };
}

// ============================================================
// GUI 本地 HTTP 服务
// ============================================================

function loadUiHtml() {
  try {
    const sea = require('node:sea');
    if (sea && typeof sea.isSea === 'function' && sea.isSea()) {
      return sea.getAsset('ui.html', 'utf8');
    }
  } catch {
    // 非 SEA 模式回退到本地文件读取
  }
  return fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// ============================================================
// 单文件桌面启动、单实例互斥与窗口唤醒
// ============================================================

const UI_WINDOW_TITLE = 'OpenCode 项目清理管家';

/** 安全控制台输出（兼容 WINDOWS_GUI 子系统无 stdout 句柄场景） */
function safeLog(msg) {
  try {
    console.log(msg);
  } catch {
    // 无控制台句柄时静默忽略
  }
}

/** 查找本机可用的 Edge 或 Chrome 可执行文件（用于独立应用窗口） */
function findAppBrowser() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/** 拉起独立桌面应用窗口（无 Edge/Chrome 时回退系统默认浏览器） */
function openUiWindow(url, profileDir) {
  const browserExe = findAppBrowser();
  if (browserExe) {
    fs.mkdirSync(profileDir, { recursive: true });
    spawn(
      browserExe,
      [
        `--app=${url}`,
        `--user-data-dir=${profileDir}`,
        '--window-size=1260,860',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=msEdgeSidebarV2',
      ],
      { detached: true, stdio: 'ignore', windowsHide: false }
    ).unref();
    return { mode: 'app', browserExe };
  }

  if (process.platform === 'win32') {
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  }
  return { mode: 'default', browserExe: null };
}

/** 延迟重试删除目录（用于清理浏览器关闭后短暂占用的临时配置目录） */
function tryRemoveDirWithRetry(dirPath, maxRetries = 4, delayMs = 200) {
  if (!dirPath) return;
  for (let i = 0; i < maxRetries; i++) {
    try {
      if (fs.existsSync(dirPath)) {
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
      return;
    } catch {
      if (i < maxRetries - 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      }
    }
  }
}

/** 清理超过 2 小时的遗留临时界面配置目录 */
function cleanupStaleProfiles(baseDir) {
  try {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    const now = Date.now();
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith('.ui-profile-')) continue;
      const full = path.join(baseDir, ent.name);
      if (!isSafeSubPath(baseDir, full)) continue;
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs >= 2 * 60 * 60 * 1000) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // 忽略正在使用的目录
      }
    }
  } catch {
    // 忽略目录枚举错误
  }
}

function getInstanceLockPath(baseDir) {
  return path.join(baseDir, '.ui-instance.lock');
}

function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readInstanceLock(lockPath) {
  try {
    if (!fs.existsSync(lockPath)) return null;
    const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (data && Number.isInteger(data.pid) && Number.isInteger(data.port) && data.token) {
      return data;
    }
  } catch {
    // 损坏的锁文件视为无效
  }
  return null;
}

function writeInstanceLock(lockPath, info) {
  try {
    fs.writeFileSync(lockPath, JSON.stringify(info), 'utf8');
  } catch {
    // 写入失败不阻断界面运行
  }
}

function clearOwnInstanceLock(lockPath) {
  try {
    const data = readInstanceLock(lockPath);
    if (!data || data.pid === process.pid) {
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    }
  } catch {
    // 忽略清理异常
  }
}

/** 唤醒并置顶已打开的 OpenCode 项目清理管家桌面窗口 */
function activateExistingUiWindow() {
  if (process.platform !== 'win32') return false;
  const psScript = `
    $ErrorActionPreference = 'SilentlyContinue'
    Add-Type -TypeDefinition @"
      using System;
      using System.Text;
      using System.Runtime.InteropServices;
      public static class OcWin {
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
        [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        public static bool FocusByTitle(string keyword) {
          IntPtr found = IntPtr.Zero;
          EnumWindows((h, l) => {
            if (!IsWindowVisible(h)) return true;
            int len = GetWindowTextLength(h);
            if (len <= 0) return true;
            StringBuilder sb = new StringBuilder(len + 1);
            GetWindowText(h, sb, sb.Capacity);
            if (sb.ToString().IndexOf(keyword, StringComparison.OrdinalIgnoreCase) >= 0) {
              found = h;
              return false;
            }
            return true;
          }, IntPtr.Zero);
          if (found != IntPtr.Zero) {
            if (IsIconic(found)) ShowWindow(found, 9);
            return SetForegroundWindow(found);
          }
          return false;
        }
      }
"@
    if ([OcWin]::FocusByTitle('${UI_WINDOW_TITLE}')) { 'OK' } else { 'MISS' }
  `;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psScript], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    }).trim();
    return out === 'OK';
  } catch {
    return false;
  }
}

/** 启动时探测同目录是否已有实例在运行；若有则请求唤醒已有窗口并返回 true */
function tryNotifyExistingInstance(baseDir) {
  const lockPath = getInstanceLockPath(baseDir);
  const existing = readInstanceLock(lockPath);
  if (!existing) return Promise.resolve(false);
  if (!isProcessAlive(existing.pid)) {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // 忽略陈旧锁清理失败
    }
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: existing.port,
        path: '/api/focus',
        method: 'POST',
        timeout: 1200,
        headers: {
          'x-oc-token': existing.token,
          'Content-Length': 0,
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 忽略陈旧锁清理失败
      }
      resolve(false);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

/** 在 WINDOWS_GUI 无黑框模式下弹出原生错误提示框，避免静默闪退 */
function showNativeErrorDialog(message) {
  if (process.platform !== 'win32') return;
  const safeMsg = String(message || '未知错误').slice(0, 800).replace(/'/g, "''");
  const psScript = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${safeMsg}', '${UI_WINDOW_TITLE}', 'OK', 'Error') | Out-Null`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psScript], {
      stdio: 'ignore',
      timeout: 15000,
      windowsHide: true,
    });
  } catch {
    // 忽略弹窗失败
  }
}

/** 启动本地 GUI HTTP 服务（单文件模式下支持单实例锁、自动打开独立窗口与自动清理） */
async function startGuiServer(env, defaultDataDir, guiOpts = {}) {
  const { openBrowser = false, singleInstance = false } = guiOpts;
  const lockPath = getInstanceLockPath(env.baseDir);
  const profileDir = openBrowser ? path.join(env.baseDir, `.ui-profile-${process.pid}`) : null;
  let cleanedUp = false;

  const cleanupResources = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (singleInstance) clearOwnInstanceLock(lockPath);
    if (profileDir) tryRemoveDirWithRetry(profileDir);
  };

  if (singleInstance) {
    const alreadyRunning = await tryNotifyExistingInstance(env.baseDir);
    if (alreadyRunning) {
      return { alreadyRunning: true };
    }
  }

  if (openBrowser) {
    cleanupStaleProfiles(env.baseDir);
  }

  const token = crypto.randomBytes(16).toString('hex');
  const html = loadUiHtml();
  let busy = false;
  const startTime = Date.now();
  let uiConnected = false;
  let lastPing = Date.now();
  let currentUrl = '';

  const gracefulExit = () => {
    cleanupResources();
    process.exit(0);
  };

  process.on('exit', () => {
    if (singleInstance) clearOwnInstanceLock(lockPath);
  });
  process.on('SIGINT', gracefulExit);
  process.on('SIGTERM', gracefulExit);

  const buildStatePayload = async (forceProcRefresh = false) => {
    const dbExists = Boolean(env.dbPath && fs.existsSync(env.dbPath));
    const scan = dbExists ? scanDatabase(env.dbPath, env.dataDir) : null;
    const procs = env.manageService
      ? await inspectRunningProcessesAsync(forceProcRefresh)
      : { serviceProcs: [], guiOrInteractiveProcs: [] };
    return {
      dbPath: env.dbPath,
      dataDir: env.dataDir,
      dbExists,
      manageService: env.manageService,
      cliFound: Boolean(env.cliPath),
      processes: {
        serviceCount: procs.serviceProcs.length,
        guiCount: procs.guiOrInteractiveProcs.length,
        items: [...procs.serviceProcs, ...procs.guiOrInteractiveProcs].map((p) => ({
          pid: p.ProcessId,
          name: p.Name,
        })),
      },
      scan,
      backups: listBackups(env.baseDir),
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && reqUrl.pathname === '/') {
        uiConnected = true;
        lastPing = Date.now();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (reqUrl.pathname.startsWith('/api/')) {
        const reqToken = req.headers['x-oc-token'] || reqUrl.searchParams.get('token');
        if (reqToken !== token) {
          sendJson(res, 403, { error: 'UNAUTHORIZED' });
          return;
        }
        uiConnected = true;
        lastPing = Date.now();
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/heartbeat') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/focus') {
        const focused = activateExistingUiWindow();
        if (!focused && openBrowser && currentUrl && !uiConnected) {
          openUiWindow(currentUrl, profileDir);
        }
        sendJson(res, 200, { ok: true, focused });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/scan') {
        sendJson(res, 200, await buildStatePayload(false));
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/sessions') {
        if (!env.dbPath || !fs.existsSync(env.dbPath)) {
          sendJson(res, 400, { error: '未加载有效的数据库' });
          return;
        }
        const scope = reqUrl.searchParams.get('scope') || '';
        const projectId = reqUrl.searchParams.get('projectId') || '';
        const directory = reqUrl.searchParams.get('directory') || '';
        const result = scanSessionsForTarget(env.dbPath, { scope, projectId, directory });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/switch-db') {
        const body = await readJsonBody(req);
        const nextPath = path.resolve(String(body.dbPath || '').replace(/^["']|["']$/g, '').trim());
        if (!nextPath || !fs.existsSync(nextPath)) {
          sendJson(res, 400, { error: '指定的数据库文件不存在' });
          return;
        }
        const testDb = new DatabaseSync(nextPath, { readOnly: true });
        try {
          const tbls = testDb
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('project','session','session_v2')")
            .all();
          if (tbls.length < 3) {
            sendJson(res, 400, { error: '该文件不是有效的 OpenCode 数据库（缺少 project/session 表）' });
            return;
          }
        } finally {
          testDb.close();
        }
        env.dbPath = nextPath;
        env.dataDir = path.dirname(nextPath);
        const isDefault =
          defaultDataDir && normalizePathKey(nextPath) === normalizePathKey(path.join(defaultDataDir, 'opencode.db'));
        env.manageService = Boolean(isDefault) && !env.forceNoService;
        invalidateProcessCache();
        sendJson(res, 200, await buildStatePayload(true));
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/open-folder') {
        const body = await readJsonBody(req);
        const target = String(body.targetPath || '');
        const resolved = target === '__BACKUPS__' ? path.join(env.baseDir, 'backups') : path.resolve(target);
        if (target === '__BACKUPS__') fs.mkdirSync(resolved, { recursive: true });
        if (!fs.existsSync(resolved)) {
          sendJson(res, 404, { error: '目录不存在' });
          return;
        }
        if (process.platform === 'win32') {
          spawn('explorer.exe', [resolved], { detached: true, stdio: 'ignore' }).unref();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          server.close(gracefulExit);
          setTimeout(gracefulExit, 300);
        }, 80);
        return;
      }

      if (busy) {
        sendJson(res, 409, { error: 'BUSY', message: '正在执行数据库操作，请稍候' });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/backup') {
        if (!env.dbPath || !fs.existsSync(env.dbPath)) {
          sendJson(res, 400, { error: '未加载有效的数据库' });
          return;
        }
        busy = true;
        try {
          const backupPath = createRollingBackup(env.dbPath, env.baseDir);
          sendJson(res, 200, { backupPath, backups: listBackups(env.baseDir) });
        } finally {
          busy = false;
        }
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/vacuum') {
        if (!env.dbPath || !fs.existsSync(env.dbPath)) {
          sendJson(res, 400, { error: '未加载有效的数据库' });
          return;
        }
        busy = true;
        let serviceWasRunning = false;
        try {
          const unlock = await tryUnlockForGui(env);
          serviceWasRunning = unlock.serviceWasRunning;
          if (unlock.locked) {
            sendJson(res, 409, { error: 'LOCKED_BY_GUI', processes: unlock.processes });
            return;
          }
          const backupPath = createRollingBackup(env.dbPath, env.baseDir);
          const vacuum = runVacuumAndCheck(env.dbPath);
          sendJson(res, 200, { backupPath, vacuum, state: await buildStatePayload(false) });
        } finally {
          if (serviceWasRunning && env.cliPath) {
            runServiceCommand(env.cliPath, 'start');
          }
          busy = false;
        }
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/restore') {
        const body = await readJsonBody(req);
        if (!env.dbPath || !fs.existsSync(env.dbPath)) {
          sendJson(res, 400, { error: '未加载有效的数据库' });
          return;
        }
        busy = true;
        let serviceWasRunning = false;
        try {
          const unlock = await tryUnlockForGui(env);
          serviceWasRunning = unlock.serviceWasRunning;
          if (unlock.locked) {
            sendJson(res, 409, { error: 'LOCKED_BY_GUI', processes: unlock.processes });
            return;
          }
          const restored = restoreBackupFile(env.dbPath, env.baseDir, String(body.backupName || ''));
          sendJson(res, 200, {
            restored: body.backupName,
            preRestoreBackup: restored.preRestoreBackup ? path.basename(restored.preRestoreBackup) : null,
            state: await buildStatePayload(false),
          });
        } finally {
          if (serviceWasRunning && env.cliPath) {
            runServiceCommand(env.cliPath, 'start');
          }
          busy = false;
        }
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/clean') {
        const body = await readJsonBody(req);
        if (!env.dbPath || !fs.existsSync(env.dbPath)) {
          sendJson(res, 400, { error: '未加载有效的数据库' });
          return;
        }
        const aIdSet = new Set(Array.isArray(body.aIds) ? body.aIds : []);
        const bDirSet = new Set(Array.isArray(body.bDirs) ? body.bDirs : []);
        if (aIdSet.size === 0 && bDirSet.size === 0) {
          sendJson(res, 400, { error: '未选择任何清理目标' });
          return;
        }

        busy = true;
        let serviceWasRunning = false;
        try {
          const unlock = await tryUnlockForGui(env);
          serviceWasRunning = unlock.serviceWasRunning;
          if (unlock.locked) {
            sendJson(res, 409, { error: 'LOCKED_BY_GUI', processes: unlock.processes });
            return;
          }

          const currentScan = scanDatabase(env.dbPath, env.dataDir);
          const selectedA = currentScan.projects.filter((p) => !p.isGlobalBucket && aIdSet.has(p.id));
          const selectedB = currentScan.globalDirs.filter((g) => bDirSet.has(g.directory));

          const backupPath = createRollingBackup(env.dbPath, env.baseDir);
          const cleanRes = executeCleanup(env.dbPath, env.dataDir, selectedA, selectedB);
          const health = checkDbHealth(env.dbPath);
          if (!health.ok) {
            throw new Error('清理后数据库完整性检查未通过');
          }
          let vacuumRes = null;
          if (body.autoVacuum) {
            vacuumRes = runVacuumAndCheck(env.dbPath);
          }
          sendJson(res, 200, {
            backupPath,
            cleanRes,
            vacuumRes,
            state: await buildStatePayload(false),
          });
        } finally {
          if (serviceWasRunning && env.cliPath) {
            runServiceCommand(env.cliPath, 'start');
          }
          busy = false;
        }
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/clean-sessions') {
        const body = await readJsonBody(req);
        if (!env.dbPath || !fs.existsSync(env.dbPath)) {
          sendJson(res, 400, { error: '未加载有效的数据库' });
          return;
        }
        const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds.filter(Boolean) : [];
        if (sessionIds.length === 0) {
          sendJson(res, 400, { error: '未选择任何会话' });
          return;
        }

        busy = true;
        let serviceWasRunning = false;
        try {
          const unlock = await tryUnlockForGui(env);
          serviceWasRunning = unlock.serviceWasRunning;
          if (unlock.locked) {
            sendJson(res, 409, { error: 'LOCKED_BY_GUI', processes: unlock.processes });
            return;
          }

          const backupPath = createRollingBackup(env.dbPath, env.baseDir);
          const cleanRes = executeCleanup(env.dbPath, env.dataDir, [], [], sessionIds);
          const health = checkDbHealth(env.dbPath);
          if (!health.ok) {
            throw new Error('清理会话后数据库完整性检查未通过');
          }
          let vacuumRes = null;
          if (body.autoVacuum) {
            vacuumRes = runVacuumAndCheck(env.dbPath);
          }
          sendJson(res, 200, {
            backupPath,
            cleanRes,
            vacuumRes,
            state: await buildStatePayload(false),
          });
        } finally {
          if (serviceWasRunning && env.cliPath) {
            runServiceCommand(env.cliPath, 'start');
          }
          busy = false;
        }
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/gc') {
        const body = await readJsonBody(req);
        if (!env.dbPath || !fs.existsSync(env.dbPath)) {
          sendJson(res, 400, { error: '未加载有效的数据库' });
          return;
        }
        const opts = {
          cleanDbOrphans: Boolean(body.cleanDbOrphans),
          cleanSnapshots: Boolean(body.cleanSnapshots),
          cleanCache: Boolean(body.cleanCache),
          truncateLogs: Boolean(body.truncateLogs),
          autoVacuum: Boolean(body.autoVacuum),
        };
        if (!opts.cleanDbOrphans && !opts.cleanSnapshots && !opts.cleanCache && !opts.truncateLogs) {
          sendJson(res, 400, { error: '请至少选择一项维护清理内容' });
          return;
        }

        busy = true;
        let serviceWasRunning = false;
        try {
          const unlock = await tryUnlockForGui(env);
          serviceWasRunning = unlock.serviceWasRunning;
          if (unlock.locked) {
            sendJson(res, 409, { error: 'LOCKED_BY_GUI', processes: unlock.processes });
            return;
          }

          const backupPath = createRollingBackup(env.dbPath, env.baseDir);
          const gcRes = executeOrphanGc(env.dbPath, env.dataDir, opts);
          const health = checkDbHealth(env.dbPath);
          if (!health.ok) {
            throw new Error('孤儿 GC 后数据库完整性检查未通过');
          }
          sendJson(res, 200, {
            backupPath,
            gcRes,
            state: await buildStatePayload(false),
          });
        } finally {
          if (serviceWasRunning && env.cliPath) {
            runServiceCommand(env.cliPath, 'start');
          }
          busy = false;
        }
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      sendJson(res, 500, { error: err && err.message ? err.message : String(err) });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  currentUrl = `http://127.0.0.1:${addr.port}/?token=${token}`;

  if (singleInstance) {
    writeInstanceLock(lockPath, {
      pid: process.pid,
      port: addr.port,
      token,
      startedAt: Date.now(),
    });
  }

  safeLog(`GUI_READY:${JSON.stringify({ port: addr.port, token, url: currentUrl })}`);

  if (openBrowser) {
    openUiWindow(currentUrl, profileDir);
  }

  // 心跳保活看门狗：界面窗口关闭后自动优雅退出并清理临时窗口配置，同时允许 F5 刷新与长耗时操作
  const watchdog = setInterval(() => {
    if (busy) {
      lastPing = Date.now();
      return;
    }
    const now = Date.now();
    if ((!uiConnected && now - startTime > 30000) || (uiConnected && now - lastPing > 6500)) {
      clearInterval(watchdog);
      server.close(gracefulExit);
      setTimeout(gracefulExit, 500);
    }
  }, 1500);
  watchdog.unref();
  return { alreadyRunning: false, port: addr.port, token, url: currentUrl };
}

// ============================================================
// 主程序入口
// ============================================================

async function runCliGc(env, baseDir, ask, skipConfirm = false) {
  const scan = scanDatabase(env.dbPath, env.dataDir);
  const o = scan.orphans;
  console.log('\n==================== 孤儿与日志维护清单 ====================');
  console.log(`  1. DB 孤儿记录   : ${o.db.totalCount} 条 (event_sequence:${o.db.eventSeqCount}, search_doc:${o.db.searchDocCount}, blob:${o.db.replBlobCount + o.db.blobCount + o.db.blobV2Count}, job/art/auto:${o.db.jobCount + o.db.artifactCount + o.db.automationCount})`);
  console.log(`  2. 无主快照目录  : ${o.snapshots.count} 个 (${formatMB(o.snapshots.totalBytes)})`);
  console.log(`  3. 无主 shell/缓存: shell ${o.cache.shellCount} 个 (${formatMB(o.cache.shellBytes)}) + storage ${o.cache.storageCount} 个 (${formatMB(o.cache.storageBytes)})`);
  console.log(`  4. 运行日志文件  : ${o.logs.count} 个 (${formatMB(o.logs.totalBytes)})`);
  console.log('🔒 安全承诺：仅清理无主孤儿记录、内部缓存与截断日志，绝不触碰本地硬盘代码目录。');

  if (!skipConfirm) {
    const ans = await ask('\n确认执行全部孤儿 GC（含截断运行日志）？输入 y 确认，其他取消: ');
    if (ans.toLowerCase() !== 'y' && ans.toLowerCase() !== 'yes') {
      console.log('已取消 GC 操作。');
      return;
    }
  }

  const { serviceWasRunning } = await ensureDatabaseUnlocked(env, ask);
  try {
    const bak = createRollingBackup(env.dbPath, baseDir);
    console.log(`✅ 维护前备份已保存: ${bak}`);
    const gcRes = executeOrphanGc(env.dbPath, env.dataDir, {
      cleanDbOrphans: true,
      cleanSnapshots: true,
      cleanCache: true,
      truncateLogs: true,
      autoVacuum: false,
    });
    console.log(
      `✅ GC 完成: 清理 event_sequence ${gcRes.deletedEventSeq} 条、search_doc ${gcRes.deletedSearchDocs} 条、blob ${gcRes.deletedBlobs} 条、快照 ${gcRes.removedSnapDirs} 个、shell ${gcRes.removedShellDirs} 个、storage ${gcRes.removedStorageFiles} 个、截断日志 ${gcRes.truncatedLogs} 个（释放磁盘 ${formatMB(gcRes.reclaimedDiskBytes)}）`
    );
  } finally {
    if (serviceWasRunning && env.cliPath) {
      runServiceCommand(env.cliPath, 'start');
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
OpenCode 本地便携单文件清理管家
用法:
  opencode-cleaner.exe [选项]

默认无参数启动时直接打开无黑框桌面图形界面。

选项:
  --db <路径>     指定自定义的 opencode.db 路径（默认自动探测本机路径）
  --dry-run       仅执行只读扫描并打印清单（含孤儿与快照统计）
  --gc            执行全局历史孤儿垃圾回收与运行日志截断
  --cli           进入终端交互清理模式
  --no-service    不自动停止或重启本机 OpenCode 后台服务
  --no-browser    仅启动本地 GUI 服务，不自动弹出浏览器窗口（测试用）
  -h, --help      显示帮助信息

提示: Windows 无黑框单文件版在 PowerShell 查看文本输出时，可附加管道（如: .\\opencode-cleaner.exe --dry-run | Out-Host）。
`);
    return;
  }

  const baseDir = getToolBaseDir();
  const defaultDataDir = findDefaultDataDir();

  // 默认双击（无 --dry-run / --gc / --cli）直接进入单文件 GUI 模式
  const runAsGui = args.gui || (!args.dryRun && !args.gc && !args.cli);
  if (runAsGui) {
    try {
      const initialDbPath = args.dbPath || (defaultDataDir ? path.join(defaultDataDir, 'opencode.db') : null);
      const initialDataDir = initialDbPath ? path.dirname(initialDbPath) : defaultDataDir;
      const isRealDefaultDb =
        initialDbPath &&
        defaultDataDir &&
        normalizePathKey(initialDbPath) === normalizePathKey(path.join(defaultDataDir, 'opencode.db'));
      const env = {
        baseDir,
        dbPath: initialDbPath,
        dataDir: initialDataDir,
        cliPath: findOpencodeCli(),
        forceNoService: args.noService,
        manageService: !args.noService && Boolean(isRealDefaultDb),
      };
      await startGuiServer(env, defaultDataDir, {
        openBrowser: !args.noBrowser,
        singleInstance: !args.noBrowser,
      });
    } catch (err) {
      const msg = `启动失败：${err && err.message ? err.message : String(err)}`;
      if (!args.noBrowser) {
        showNativeErrorDialog(msg);
      } else {
        console.error(msg);
      }
      process.exitCode = 1;
    }
    return;
  }

  const prompter = args.dryRun ? null : createPrompter();
  const ask = prompter ? prompter.ask : async () => 'q';

  try {
    let dbPath = args.dbPath || (defaultDataDir ? path.join(defaultDataDir, 'opencode.db') : null);

    while (!dbPath || !fs.existsSync(dbPath)) {
      if (args.dryRun || args.gc) {
        console.error('❌ 未找到 opencode.db，请通过 --db <路径> 指定。');
        process.exitCode = 1;
        return;
      }
      console.log('⚠️ 未能自动探测到本机 opencode.db。');
      const inputPath = await ask('请拖入或粘贴 opencode.db 完整路径（直接回车退出）: ');
      if (!inputPath) return;
      dbPath = path.resolve(inputPath.replace(/^["']|["']$/g, ''));
    }

    const dataDir = path.dirname(dbPath);
    const isRealDefaultDb =
      defaultDataDir && normalizePathKey(dbPath) === normalizePathKey(path.join(defaultDataDir, 'opencode.db'));
    const env = {
      baseDir,
      dbPath,
      dataDir,
      cliPath: findOpencodeCli(),
      manageService: !args.noService && Boolean(isRealDefaultDb),
    };

    if (args.gc) {
      await runCliGc(env, baseDir, ask, Boolean(args.noService && !process.stdin.isTTY));
      return;
    }

    let scan = scanDatabase(dbPath, dataDir);
    printScanReport(scan, dbPath);

    if (args.dryRun) return;

    while (true) {
      console.log('\n可用指令：');
      console.log('  - 输入编号/区间：如 A3, A5-A7, B1, B2-B6（可混用）');
      console.log('  - 快捷批量选择 ：ghost（幽灵项）| empty（A区0会话项）| sys（系统/父级目录）');
      console.log('  - 维护与其他   ：gc（清理全局孤儿记录/缓存/日志）| vacuum（压缩数据库）| rescan（重新扫描）| q（退出）');
      const cmd = await ask('\n请选择要清理的项目或输入指令: ');
      if (prompter && prompter.isClosed() && !cmd) break;
      const parsed = parseSelection(cmd, scan);

      if (parsed.action === 'empty_input') continue;
      if (parsed.action === 'quit') {
        console.log('已退出，未做任何修改。');
        break;
      }
      if (parsed.action === 'rescan') {
        scan = scanDatabase(dbPath, dataDir);
        printScanReport(scan, dbPath);
        continue;
      }
      if (parsed.action === 'gc') {
        await runCliGc(env, baseDir, ask, false);
        scan = scanDatabase(dbPath, dataDir);
        printScanReport(scan, dbPath);
        continue;
      }

      if (parsed.action === 'vacuum_only') {
        const { serviceWasRunning } = await ensureDatabaseUnlocked(env, ask);
        try {
          console.log('\n正在创建压缩前安全备份...');
          const bak = createRollingBackup(dbPath, baseDir);
          console.log(`✅ 备份已保存: ${bak}`);
          console.log('正在执行 WAL 合并与 VACUUM 压缩...');
          const v = runVacuumAndCheck(dbPath);
          console.log(`✅ 压缩完成: ${formatMB(v.before)} -> ${formatMB(v.after)}（释放 ${formatMB(v.saved)}）`);
        } finally {
          if (serviceWasRunning && env.cliPath) {
            console.log('正在恢复启动 OpenCode 后台服务...');
            runServiceCommand(env.cliPath, 'start');
          }
        }
        scan = scanDatabase(dbPath, dataDir);
        printScanReport(scan, dbPath);
        continue;
      }

      for (const w of parsed.warnings) console.log(`⚠️ ${w}`);
      const { selectedA, selectedB } = parsed;
      if (selectedA.length === 0 && selectedB.length === 0) {
        console.log('未选中任何有效项目，请重新输入。');
        continue;
      }

      const uniqueSidSet = new Set();
      let estSnapBytes = 0;
      for (const p of selectedA) {
        for (const sid of p.sids) uniqueSidSet.add(sid);
        estSnapBytes += p.snapBytes;
      }
      for (const g of selectedB) {
        for (const sid of g.sids) uniqueSidSet.add(sid);
        estSnapBytes += g.snapBytes || 0;
      }

      console.log('\n==================== 待清理清单确认 ====================');
      if (selectedA.length > 0) {
        console.log(`[A区 独立项目] 共 ${selectedA.length} 项：`);
        for (const p of selectedA) {
          console.log(`  - ${p.code}: ${p.worktree} (会话:${p.sessCount}, 快照:${formatMB(p.snapBytes)})`);
        }
      }
      if (selectedB.length > 0) {
        console.log(`[B区 global 散落目录] 共 ${selectedB.length} 组：`);
        for (const g of selectedB) {
          console.log(`  - ${g.code}: ${g.directory} (会话:${g.sessCount}, 快照:${formatMB(g.snapBytes || 0)})`);
        }
      }
      console.log(`预计清理关联会话: ${uniqueSidSet.size} 条 | 快照释放约: ${formatMB(estSnapBytes)}`);
      console.log('🔒 安全承诺：硬锁定仅清理 OpenCode 记录与内部缓存，绝不删除任何本地硬盘项目文件夹！');

      const confirm = await ask('\n确认执行清理？输入 y 确认，其他任意键取消: ');
      if (confirm.toLowerCase() !== 'y' && confirm.toLowerCase() !== 'yes') {
        console.log('已取消本次清理。');
        continue;
      }

      const { serviceWasRunning } = await ensureDatabaseUnlocked(env, ask);
      try {
        console.log('\n[1/4] 正在生成安全备份（./backups/ 滚动保留最新 5 份）...');
        const bakPath = createRollingBackup(dbPath, baseDir);
        console.log(`✅ 备份完成: ${bakPath}`);

        console.log('[2/4] 正在执行事务级数据库清理与内部缓存删除...');
        const res = executeCleanup(dbPath, dataDir, selectedA, selectedB);
        console.log(
          `✅ 清理完成: 删除 project ${res.deletedProjectCount} 条, 独立会话 ${res.deletedUniqueSessions} 条, 快照目录 ${res.removedSnapDirs} 个, shell目录 ${res.removedShellDirs} 个, 差异文件 ${res.removedStorageFiles} 个`
        );

        console.log('[3/4] 正在检查数据库健康状态与空闲页...');
        const health = checkDbHealth(dbPath);
        if (!health.ok) {
          throw new Error('清理后数据库完整性检查未通过！请用 ./backups/ 中的备份恢复。');
        }
        console.log(`✅ 完整性校验: ok | 当前空闲页: ${formatMB(health.freelistBytes)}`);

        const thresholdBytes = 50 * 1024 * 1024;
        if (health.freelistBytes >= thresholdBytes || res.deletedUniqueSessions > 0) {
          const vAns = await ask(
            `当前可回收空闲页 ${formatMB(health.freelistBytes)}，是否立即执行 VACUUM 压缩数据库？(Y/n): `
          );
          if (vAns === '' || vAns.toLowerCase() === 'y' || vAns.toLowerCase() === 'yes') {
            const vRes = runVacuumAndCheck(dbPath);
            console.log(`✅ VACUUM 完成: ${formatMB(vRes.before)} -> ${formatMB(vRes.after)}（释放 ${formatMB(vRes.saved)}）`);
          }
        }
      } finally {
        if (serviceWasRunning && env.cliPath) {
          console.log('[4/4] 正在恢复启动 OpenCode 后台服务...');
          const ok = runServiceCommand(env.cliPath, 'start');
          console.log(ok ? '✅ 后台服务已恢复运行。' : '⚠️ 后台服务自动重启失败，请手动重启 OpenCode。');
        }
      }

      const next = await ask('\n是否继续扫描并清理其他项目？(y 继续 / 回车退出): ');
      if (next.toLowerCase() === 'y') {
        scan = scanDatabase(dbPath, dataDir);
        printScanReport(scan, dbPath);
      } else {
        break;
      }
    }
  } catch (err) {
    if (err && err.message === 'USER_ABORTED_LOCK') {
      console.log('已取消操作。');
    } else {
      console.error('\n❌ 运行出错:', err && err.stack ? err.stack : err);
      process.exitCode = 1;
      if (prompter && process.stdin.isTTY) {
        await ask('\n按回车键退出...');
      }
    }
  } finally {
    if (prompter) prompter.close();
  }
}

module.exports = {
  normalizePathKey,
  isSafeSubPath,
  parseArgs,
  parseSnapshotWorktree,
  scanSnapshotMap,
  scanDatabase,
  scanSessionsForTarget,
  scanOrphans,
  executeCleanup,
  executeOrphanGc,
  createRollingBackup,
  createPreRestoreBackup,
  listBackups,
  restoreBackupFile,
  runVacuumAndCheck,
  checkDbHealth,
  parseSelection,
  inspectRunningProcessesAsync,
  invalidateProcessCache,
  findAppBrowser,
  tryNotifyExistingInstance,
  startGuiServer,
};

if (isMainExecution()) {
  main();
}
