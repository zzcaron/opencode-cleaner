'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const cleaner = require('../src/opencode-cleaner.cjs');

const SANDBOX_ROOT = path.resolve(__dirname, '..', 'cache', 'test-sandbox');

/** 创建独立测试沙盒（严格位于项目 cache/test-sandbox 下） */
function createSandbox(name) {
  const root = path.join(SANDBOX_ROOT, `${name}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`);
  const dataDir = path.join(root, 'data');
  const toolDir = path.join(root, 'tool');
  const workspaceDir = path.join(root, 'workspaces');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toolDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const dbPath = path.join(dataDir, 'opencode.db');
  initTestSchema(dbPath);
  return { root, dataDir, toolDir, workspaceDir, dbPath };
}

/** 创建仿真本地项目目录及源码文件，用于验证安全红线（绝不被触碰） */
function createFakeWorkspace(workspaceDir, name) {
  const dir = path.join(workspaceDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const codeFile = path.join(dir, 'index.js');
  fs.writeFileSync(codeFile, `// local source for ${name}\n`, 'utf8');
  return { dir, codeFile };
}

/** 创建仿真 OpenCode SQLite Schema（含 FTS5 contentless_delete=1 与触发器） */
function initTestSchema(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE project (
      id TEXT PRIMARY KEY,
      worktree TEXT NOT NULL,
      vcs TEXT,
      time_created INTEGER NOT NULL DEFAULT 0,
      time_updated INTEGER NOT NULL DEFAULT 0,
      time_active INTEGER NOT NULL DEFAULT 0,
      time_archived INTEGER
    );
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      directory TEXT NOT NULL,
      title TEXT NOT NULL,
      time_created INTEGER NOT NULL DEFAULT 0,
      time_updated INTEGER NOT NULL DEFAULT 0,
      time_archived INTEGER,
      FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      data TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      data TEXT NOT NULL,
      FOREIGN KEY (message_id) REFERENCES message(id) ON DELETE CASCADE
    );
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      directory TEXT NOT NULL,
      title TEXT,
      time_created INTEGER NOT NULL DEFAULT 0,
      time_updated INTEGER NOT NULL DEFAULT 0,
      time_archived INTEGER,
      FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal),
      FOREIGN KEY (message_id) REFERENCES session_message(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
    );
    CREATE TABLE session_search_document (
      id INTEGER PRIMARY KEY,
      source_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE session_search USING fts5(
      title, summary, user_text, assistant_text,
      content='', contentless_delete=1, tokenize='porter unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER session_search_session_insert AFTER INSERT ON session_v2 WHEN trim(coalesce(NEW.title, '')) <> '' BEGIN
      INSERT INTO session_search_document (source_id, session_id) VALUES (NEW.id, NEW.id);
      INSERT INTO session_search (rowid, title, summary, user_text, assistant_text)
        SELECT id, NEW.title, NULL, NULL, NULL FROM session_search_document WHERE source_id = NEW.id;
    END;
    CREATE TRIGGER session_search_session_delete AFTER DELETE ON session_v2 BEGIN
      DELETE FROM session_search WHERE rowid = (SELECT id FROM session_search_document WHERE source_id = OLD.id);
      DELETE FROM session_search_document WHERE source_id = OLD.id;
    END;
    CREATE TRIGGER session_search_message_insert AFTER INSERT ON session_message WHEN NEW.type IN ('user','assistant') BEGIN
      INSERT INTO session_search_document (source_id, session_id) VALUES (NEW.id, NEW.session_id);
      INSERT INTO session_search (rowid, title, summary, user_text, assistant_text)
        SELECT id, NULL, NULL, NEW.data, NULL FROM session_search_document WHERE source_id = NEW.id;
    END;
    CREATE TRIGGER session_search_message_delete AFTER DELETE ON session_message WHEN OLD.type IN ('user','assistant') BEGIN
      DELETE FROM session_search WHERE rowid = (SELECT id FROM session_search_document WHERE source_id = OLD.id);
      DELETE FROM session_search_document WHERE source_id = OLD.id;
    END;
    CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, owner_id TEXT);
    CREATE TABLE event (
      id TEXT PRIMARY KEY,
      aggregate_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      data TEXT NOT NULL,
      FOREIGN KEY (aggregate_id) REFERENCES event_sequence(aggregate_id) ON DELETE CASCADE
    );
    CREATE TABLE job (notification_id TEXT PRIMARY KEY, session_id TEXT, child_session_id TEXT);
    CREATE TABLE artifact (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT);
    CREATE TABLE automation (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT);
    CREATE TABLE codemode_repl_blob (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL);
    CREATE TABLE codemode_repl_blob_ref (
      session_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY (session_id, hash),
      FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
    );
    CREATE TABLE blob (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL);
    CREATE TABLE blob_ref (
      session_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY (session_id, hash),
      FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
    );
    CREATE TABLE blob_v2 (id TEXT PRIMARY KEY, session_id TEXT, bytes INTEGER NOT NULL);
    CREATE TABLE blob_ref_v2 (
      session_id TEXT NOT NULL,
      blob_id TEXT NOT NULL,
      PRIMARY KEY (session_id, blob_id),
      FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE,
      FOREIGN KEY (blob_id) REFERENCES blob_v2(id) ON DELETE CASCADE
    );
  `);
  db.close();
}

function writeSnapshotDir(dataDir, subPath, { worktree, alternates, payloadSize = 1024 } = {}) {
  const dir = path.join(dataDir, 'snapshot', ...subPath);
  fs.mkdirSync(dir, { recursive: true });
  if (worktree) {
    fs.writeFileSync(path.join(dir, 'config'), `[core]\n\tbare = false\n\tworktree = ${worktree.replace(/\\/g, '/')}\n`, 'utf8');
  }
  if (alternates) {
    const infoDir = path.join(dir, 'objects', 'info');
    fs.mkdirSync(infoDir, { recursive: true });
    fs.writeFileSync(path.join(infoDir, 'alternates'), alternates, 'utf8');
  }
  fs.writeFileSync(path.join(dir, 'pack.bin'), Buffer.alloc(payloadSize, 1));
  return dir;
}

describe('OpenCode 清理管家沙盒回归测试', () => {
  after(() => {
    fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true });
  });

  test('1. snapshot/global worktree 反向映射（config 与 alternates）及孤儿识别', () => {
    const sb = createSandbox('snap_map');
    const wsA = createFakeWorkspace(sb.workspaceDir, 'ProjA');
    const wsB = createFakeWorkspace(sb.workspaceDir, 'ProjB');
    const wsOrphan = createFakeWorkspace(sb.workspaceDir, 'ProjOrphan');

    const db = new DatabaseSync(sb.dbPath);
    db.prepare('INSERT INTO project (id, worktree, time_updated) VALUES (?, ?, ?)').run('global', wsA.dir, 100);
    db.prepare('INSERT INTO project (id, worktree, time_updated) VALUES (?, ?, ?)').run('proj_a', wsA.dir, 200);
    db.prepare('INSERT INTO session_v2 (id, project_id, directory, title, time_updated) VALUES (?, ?, ?, ?, ?)').run('ses_b1', 'global', wsB.dir, 'B会话', 300);
    db.close();

    writeSnapshotDir(sb.dataDir, ['global', 'hash_a'], { worktree: wsA.dir, payloadSize: 2048 });
    writeSnapshotDir(sb.dataDir, ['global', 'hash_b'], { alternates: `${wsB.dir}\\.git\\objects\n`, payloadSize: 4096 });
    writeSnapshotDir(sb.dataDir, ['global', 'hash_orphan'], { worktree: wsOrphan.dir, payloadSize: 1024 });

    const scan = cleaner.scanDatabase(sb.dbPath, sb.dataDir);
    const projA = scan.projects.find((p) => p.id === 'proj_a');
    const dirB = scan.globalDirs.find((g) => cleaner.normalizePathKey(g.directory) === cleaner.normalizePathKey(wsB.dir));

    assert.ok(projA, '应识别 A 区 proj_a');
    assert.ok(projA.globalSnapBytes >= 2048, 'A 区应映射 global 快照字节数');
    assert.ok(dirB && dirB.snapBytes >= 4096, 'B 区应通过 alternates 回退映射快照字节数');
    assert.equal(scan.orphans.snapshots.count, 1, '应仅识别 1 个孤儿快照');
    assert.equal(scan.orphans.snapshots.items[0].hash, 'hash_orphan');

    assert.ok(fs.existsSync(wsA.codeFile) && fs.existsSync(wsB.codeFile) && fs.existsSync(wsOrphan.codeFile));
  });

  test('2. 二级会话下钻与单会话精准清理（含多层子会话递归与 FTS5 触发器）', () => {
    const sb = createSandbox('session_drill');
    const ws = createFakeWorkspace(sb.workspaceDir, 'MainProj');

    const db = new DatabaseSync(sb.dbPath);
    db.prepare('INSERT INTO project (id, worktree, time_updated) VALUES (?, ?, ?)').run('global', ws.dir, 100);
    db.prepare('INSERT INTO project (id, worktree, time_updated) VALUES (?, ?, ?)').run('proj_main', ws.dir, 500);
    // 待删主会话 + 二级子会话 + 三级孙会话
    db.prepare('INSERT INTO session_v2 (id, project_id, parent_id, directory, title, time_updated) VALUES (?, ?, ?, ?, ?, ?)').run('ses_root_del', 'proj_main', null, ws.dir, '旧会话待清理', 1000);
    db.prepare('INSERT INTO session_v2 (id, project_id, parent_id, directory, title, time_updated) VALUES (?, ?, ?, ?, ?, ?)').run('ses_child_1', 'proj_main', 'ses_root_del', ws.dir, '子任务1', 1100);
    db.prepare('INSERT INTO session_v2 (id, project_id, parent_id, directory, title, time_updated) VALUES (?, ?, ?, ?, ?, ?)').run('ses_grand_1', 'proj_main', 'ses_child_1', ws.dir, '孙任务1', 1200);
    db.prepare('INSERT INTO session_message (id, session_id, type, data) VALUES (?, ?, ?, ?)').run('msg_del_1', 'ses_root_del', 'user', 'x'.repeat(2000));
    db.prepare('INSERT INTO session_message (id, session_id, type, data) VALUES (?, ?, ?, ?)').run('msg_del_2', 'ses_grand_1', 'assistant', 'y'.repeat(1500));
    // 需保留的活跃会话
    db.prepare('INSERT INTO session_v2 (id, project_id, parent_id, directory, title, time_updated) VALUES (?, ?, ?, ?, ?, ?)').run('ses_keep', 'proj_main', null, ws.dir, '重要会话保留', 9000);
    db.prepare('INSERT INTO session_message (id, session_id, type, data) VALUES (?, ?, ?, ?)').run('msg_keep', 'ses_keep', 'user', 'z'.repeat(300));
    db.close();

    const drill = cleaner.scanSessionsForTarget(sb.dbPath, { scope: 'A', projectId: 'proj_main' });
    assert.equal(drill.totalSessions, 4);
    assert.equal(drill.roots.length, 2);
    const delRoot = drill.roots.find((r) => r.id === 'ses_root_del');
    assert.equal(delRoot.childCount, 2, '应递归统计 2 个后代子会话');
    assert.equal(delRoot.msgCount, 2);
    assert.equal(delRoot.estBytes, 3500);

    const res = cleaner.executeCleanup(sb.dbPath, sb.dataDir, [], [], ['ses_root_del']);
    assert.equal(res.deletedUniqueSessions, 3, '应一次性递归删除主/子/孙 3 条会话');
    assert.equal(res.deletedProjectCount, 0, '不得删除所属项目');

    const checkDb = new DatabaseSync(sb.dbPath, { readOnly: true });
    assert.equal(checkDb.prepare('SELECT COUNT(*) as c FROM project WHERE id = ?').get('proj_main').c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) as c FROM session_v2').get().c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) as c FROM session_search_document WHERE session_id = ?').get('ses_root_del').c, 0);
    assert.equal(checkDb.prepare('SELECT COUNT(*) as c FROM session_search_document WHERE session_id = ?').get('ses_keep').c, 2);
    checkDb.close();

    assert.ok(fs.existsSync(ws.codeFile), '本地源码文件必须完好无损');
  });

  test('3. 大批量会话（>1200 条）TEMP TABLE 无变量越界 + 共享快照保护 + shell 联动清理', () => {
    const sb = createSandbox('bulk_temp_table');
    const wsDel = createFakeWorkspace(sb.workspaceDir, 'BulkDel');
    const wsShared = createFakeWorkspace(sb.workspaceDir, 'Shared');

    const db = new DatabaseSync(sb.dbPath);
    db.exec('BEGIN;');
    db.prepare('INSERT INTO project (id, worktree, time_updated) VALUES (?, ?, ?)').run('global', wsShared.dir, 1);
    db.prepare('INSERT INTO project (id, worktree, time_updated) VALUES (?, ?, ?)').run('proj_bulk', wsDel.dir, 2);
    db.prepare('INSERT INTO project (id, worktree, time_updated) VALUES (?, ?, ?)').run('proj_shared_a', wsShared.dir, 3);
    db.prepare('INSERT INTO session_v2 (id, project_id, directory, title) VALUES (?, ?, ?, ?)').run('ses_shared_b', 'global', wsShared.dir, '共享存活');

    const insS = db.prepare('INSERT INTO session_v2 (id, project_id, directory, title) VALUES (?, ?, ?, ?)');
    const insEs = db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, 1)');
    for (let i = 0; i < 1250; i++) {
      const sid = `ses_bulk_${i}`;
      insS.run(sid, 'proj_bulk', wsDel.dir, `bulk-${i}`);
      insEs.run(sid);
    }
    db.prepare('INSERT INTO job (notification_id, session_id) VALUES (?, ?)').run('job_1', 'ses_bulk_10');
    db.prepare('INSERT INTO artifact (id, project_id, session_id) VALUES (?, ?, ?)').run('art_1', 'proj_bulk', 'ses_bulk_11');
    db.prepare('INSERT INTO automation (id, project_id, session_id) VALUES (?, ?, ?)').run('auto_1', 'proj_bulk', null);
    db.prepare('INSERT INTO codemode_repl_blob (hash, bytes, data) VALUES (?, ?, ?)').run('bh_bulk', 16, Buffer.alloc(16));
    db.prepare('INSERT INTO codemode_repl_blob_ref (session_id, hash) VALUES (?, ?)').run('ses_bulk_12', 'bh_bulk');
    db.exec('COMMIT;');
    db.close();

    const delSnap = writeSnapshotDir(sb.dataDir, ['global', 'hash_del'], { worktree: wsDel.dir });
    const sharedSnap = writeSnapshotDir(sb.dataDir, ['global', 'hash_shared'], { worktree: wsShared.dir });
    const delShell = path.join(sb.dataDir, 'shell', 'proj_bulk');
    fs.mkdirSync(delShell, { recursive: true });
    fs.writeFileSync(path.join(delShell, 'sh_1.out'), 'temp', 'utf8');

    const res = cleaner.executeCleanup(
      sb.dbPath,
      sb.dataDir,
      [{ id: 'proj_bulk', worktree: wsDel.dir }, { id: 'proj_shared_a', worktree: wsShared.dir }],
      []
    );
    assert.equal(res.deletedUniqueSessions, 1250);
    assert.equal(res.deletedProjectCount, 2);
    assert.equal(res.es, 1250);
    assert.equal(res.job, 1);
    assert.equal(res.artifact, 1);
    assert.equal(res.automation, 1);
    assert.equal(res.blobs, 1);
    assert.equal(res.removedShellDirs, 1);
    assert.ok(!fs.existsSync(delSnap), '引用归零的 global 快照应被清理');
    assert.ok(fs.existsSync(sharedSnap), '仍被 B 区会话引用的共享快照不得误删');
    assert.ok(!fs.existsSync(delShell), '已删项目的 shell 目录应联动清理');
    assert.ok(fs.existsSync(wsDel.codeFile) && fs.existsSync(wsShared.codeFile), '本地源码目录绝不能被删除');
  });

  test('4. 全局孤儿 GC（event_sequence/search_doc/blob/快照/shell/storage/日志截断）', () => {
    const sb = createSandbox('orphan_gc');
    const wsAlive = createFakeWorkspace(sb.workspaceDir, 'Alive');
    const wsDead = createFakeWorkspace(sb.workspaceDir, 'Dead');

    const db = new DatabaseSync(sb.dbPath);
    db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('global', wsAlive.dir);
    db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('proj_alive', wsAlive.dir);
    db.prepare('INSERT INTO session_v2 (id, project_id, directory, title) VALUES (?, ?, ?, ?)').run('ses_alive', 'proj_alive', wsAlive.dir, '存活');
    db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, 1)').run('ses_alive');
    db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, 2)').run('ses_dead_orphan');
    db.prepare('INSERT INTO event_sequence (aggregate_id, seq) VALUES (?, 3)').run('sys_non_session_keep');
    db.prepare('INSERT INTO event (id, aggregate_id, seq, data) VALUES (?, ?, 1, ?)').run('evt_dead', 'ses_dead_orphan', '{}');
    db.prepare('INSERT INTO session_search_document (source_id, session_id) VALUES (?, ?)').run('doc_dead', 'ses_dead_orphan');
    db.prepare('INSERT INTO codemode_repl_blob (hash, bytes, data) VALUES (?, 32, ?)').run('bh_orphan', Buffer.alloc(32));
    db.prepare('INSERT INTO blob_v2 (id, session_id, bytes) VALUES (?, ?, 64)').run('bv2_orphan', 'ses_dead_orphan');
    db.prepare('INSERT INTO job (notification_id, session_id) VALUES (?, ?)').run('job_orphan', 'ses_dead_orphan');
    db.prepare('INSERT INTO artifact (id, project_id, session_id) VALUES (?, ?, ?)').run('art_orphan', 'proj_dead', null);
    db.prepare('INSERT INTO automation (id, project_id, session_id) VALUES (?, ?, ?)').run('auto_orphan', 'proj_dead', null);
    db.close();

    const orphanSnap = writeSnapshotDir(sb.dataDir, ['global', 'hash_dead'], { worktree: wsDead.dir, payloadSize: 512 });
    const orphanShell = path.join(sb.dataDir, 'shell', 'proj_dead');
    fs.mkdirSync(orphanShell, { recursive: true });
    fs.writeFileSync(path.join(orphanShell, 'a.out'), '123', 'utf8');
    const globalShell = path.join(sb.dataDir, 'shell', 'global');
    fs.mkdirSync(globalShell, { recursive: true });
    fs.writeFileSync(path.join(globalShell, 'keep.out'), 'keep', 'utf8');

    const diffDir = path.join(sb.dataDir, 'storage', 'session_diff');
    fs.mkdirSync(diffDir, { recursive: true });
    const orphanDiff = path.join(diffDir, 'ses_dead_orphan.json');
    const aliveDiff = path.join(diffDir, 'ses_alive.json');
    const migFile = path.join(sb.dataDir, 'storage', 'migration');
    fs.writeFileSync(orphanDiff, '{}', 'utf8');
    fs.writeFileSync(aliveDiff, '{}', 'utf8');
    fs.writeFileSync(migFile, '1', 'utf8');

    const logDir = path.join(sb.dataDir, 'log');
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, 'opencode.log');
    fs.writeFileSync(logFile, 'L'.repeat(4096), 'utf8');

    const gcRes = cleaner.executeOrphanGc(sb.dbPath, sb.dataDir, {
      cleanDbOrphans: true,
      cleanSnapshots: true,
      cleanCache: true,
      truncateLogs: true,
    });
    assert.equal(gcRes.deletedEventSeq, 1);
    assert.equal(gcRes.deletedSearchDocs, 1);
    assert.equal(gcRes.deletedBlobs, 2);
    assert.equal(gcRes.deletedJobs, 1);
    assert.equal(gcRes.deletedArtifacts, 1);
    assert.equal(gcRes.deletedAutomations, 1);
    assert.equal(gcRes.removedSnapDirs, 1);
    assert.equal(gcRes.removedShellDirs, 1);
    assert.equal(gcRes.removedStorageFiles, 1);
    assert.equal(gcRes.truncatedLogs, 1);

    assert.ok(!fs.existsSync(orphanSnap));
    assert.ok(!fs.existsSync(orphanShell));
    assert.ok(fs.existsSync(globalShell), 'shell/global 不得被误删');
    assert.ok(!fs.existsSync(orphanDiff) && fs.existsSync(aliveDiff) && fs.existsSync(migFile));
    assert.equal(fs.statSync(logFile).size, 0, '日志文件应被安全截断为 0 字节');
    assert.ok(fs.existsSync(wsAlive.codeFile) && fs.existsSync(wsDead.codeFile), '本地代码文件必须完好无损');

    const checkDb = new DatabaseSync(sb.dbPath, { readOnly: true });
    assert.equal(checkDb.prepare('SELECT COUNT(*) as c FROM event_sequence WHERE aggregate_id = ?').get('sys_non_session_keep').c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) as c FROM event_sequence WHERE aggregate_id = ?').get('ses_alive').c, 1);
    assert.equal(checkDb.prepare('SELECT COUNT(*) as c FROM event WHERE id = ?').get('evt_dead').c, 0);
    checkDb.close();
  });

  test('5. restoreBackupFile 自动生成恢复前后悔药快照并支持二次回滚', () => {
    const sb = createSandbox('pre_restore');
    const db = new DatabaseSync(sb.dbPath);
    db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('p1', 'D:/Fake/Old');
    db.close();

    const oldBakPath = cleaner.createRollingBackup(sb.dbPath, sb.toolDir);
    const oldBakName = path.basename(oldBakPath);

    // 模拟用户后续新增了项目 p2
    const db2 = new DatabaseSync(sb.dbPath);
    db2.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run('p2', 'D:/Fake/New');
    db2.close();

    // 误恢复旧备份 -> 自动生成 pre_restore 快照
    const restoreRes = cleaner.restoreBackupFile(sb.dbPath, sb.toolDir, oldBakName);
    assert.ok(restoreRes.preRestoreBackup && fs.existsSync(restoreRes.preRestoreBackup));
    assert.match(path.basename(restoreRes.preRestoreBackup), /^opencode_pre_restore_/);

    let verifyDb = new DatabaseSync(sb.dbPath, { readOnly: true });
    assert.equal(verifyDb.prepare('SELECT COUNT(*) as c FROM project').get().c, 1, '已回到旧备份状态');
    verifyDb.close();

    // 通过自动生成的后悔药快照回滚找回 p2
    cleaner.restoreBackupFile(sb.dbPath, sb.toolDir, path.basename(restoreRes.preRestoreBackup));
    verifyDb = new DatabaseSync(sb.dbPath, { readOnly: true });
    assert.equal(verifyDb.prepare('SELECT COUNT(*) as c FROM project').get().c, 2, '应完整回滚恢复 p2');
    verifyDb.close();

    // 验证列表正确标记 isPreRestore
    const list = cleaner.listBackups(sb.toolDir);
    assert.ok(list.some((b) => b.isPreRestore), '备份列表应区分恢复前自动快照');
  });

  test('6. 安全红线：路径越界检查与 CLI gc 指令解析', () => {
    assert.equal(cleaner.isSafeSubPath('D:/a/snapshot', 'D:/a/snapshot/hash1'), true);
    assert.equal(cleaner.isSafeSubPath('D:/a/snapshot', 'D:/a/snapshot'), false);
    assert.equal(cleaner.isSafeSubPath('D:/a/snapshot', 'D:/a/snapshot/../workspace'), false);
    assert.equal(cleaner.isSafeSubPath('D:/a/snapshot', 'D:/a/snapshot2/foo'), false);

    const parsed = cleaner.parseSelection('gc', { projects: [], globalDirs: [] });
    assert.equal(parsed.action, 'gc');
  });

  test('7. 单文件参数解析（默认 GUI / --cli / --no-browser）与陈旧实例锁清理', async () => {
    const def = cleaner.parseArgs([]);
    assert.equal(def.cli, false);
    assert.equal(def.gui, false);
    assert.equal(def.dryRun, false);
    assert.equal(def.gc, false);

    const cliOpts = cleaner.parseArgs(['--cli', '--no-service']);
    assert.equal(cliOpts.cli, true);
    assert.equal(cliOpts.noService, true);

    const guiOpts = cleaner.parseArgs(['--gui', '--no-browser']);
    assert.equal(guiOpts.gui, true);
    assert.equal(guiOpts.noBrowser, true);

    // 验证指向不存在 PID 的陈旧锁会被自动清理且返回 false
    const sb = createSandbox('stale_lock');
    const lockPath = path.join(sb.toolDir, '.ui-instance.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, port: 12345, token: 'abc' }), 'utf8');
    const hit = await cleaner.tryNotifyExistingInstance(sb.toolDir);
    assert.equal(hit, false);
    assert.equal(fs.existsSync(lockPath), false, '陈旧锁文件应被自动清理');
  });
});
