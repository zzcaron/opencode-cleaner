# OpenCode 项目清理管家（单文件桌面便携版）

> 因为open code最新版无法删除项目，所以才有了这个项目

这是一个**真·单文件、免安装、零外部依赖**的 Windows 桌面软件。只需将单个 **`opencode-cleaner.exe`** 发送或发布到 GitHub Releases（可选附带本 `README.md`），在任意 Windows 10/11 电脑双击即可直接运行，用于直观浏览并安全清理 OpenCode 中不再需要的历史项目、单条会话、孤儿记录与内部缓存。

## 文件说明

* `opencode-cleaner.exe`：唯一可执行程序（内置 Node.js 与 SQLite 3.53 引擎，PE `WINDOWS_GUI` 无黑框子系统，双击直接打开现代图形界面，支持单实例互斥与已有窗口唤醒）。
* `backups\`：运行时自动创建在程序同级目录的数据库备份文件夹：
  * 常规备份 `opencode_backup_*.db`：每次清理、维护或压缩前自动生成（`VACUUM INTO` + 完整性校验），滚动保留最近 5 份。
  * 恢复前自动快照 `opencode_pre_restore_*.db`：从任意备份恢复前自动保存当前数据库状态，独立滚动保留最近 2 份（不挤占常规备份配额）。

> **分发提示**：向他人分享或上传 GitHub Releases 时，只需上传 `opencode-cleaner.exe`（不要包含本机运行后生成的 `backups\` 目录）。

## 核心功能亮点

* **A / B 双区透明视图与精准快照映射**
  * **A 区 · 独立项目表 (`project`)**：展示工作区路径、会话数（v1/v2 去重）、真实快照占用（自动反向映射 `snapshot/<project_id>` 与 `snapshot/global/<hash>`）及最后活跃时间，自动标记幽灵目录、0 会话空项目、重复路径、全局配置目录与系统/父目录。
  * **B 区 · `global` 散落目录**：按真实 `directory` 拆解 `global` 桶历史会话，展示代表性会话标题与关联快照体积。
  * 支持列头双向排序（路径、会话数、快照占用、活跃时间）、整行点击勾选与按住 `Shift` 连续区间批量勾选。
* **二级“会话清单”下钻清理**
  * 点击 A/B 区任意项目或目录的 **“管理会话”** 滑出右侧抽屉，查看主会话的消息数、SQL 层字节估算体积、关联子会话数与活跃时间。
  * 支持关键词过滤、列排序、`Shift` 连选，以及快捷勾选 **>30 天** / **>7 天** / **空或无标题** 会话，在不删除项目的前提下精准瘦身主力项目。
* **孤儿与日志维护（GC）**
  * 独立 **“孤儿与日志维护”** 标签页自动扫描并分项展示：
    * 数据库历史孤儿记录（无主 `ses_*` 的 `event_sequence`、残留 `session_search_document`、无引用 `codemode_repl_blob` / `blob` / `blob_v2`、无主 `job` / `artifact` / `automation`）；
    * 磁盘无主 Git 快照目录（`snapshot/<dead_id>` 与已无任何存活项目/会话引用的 `snapshot/global/<hash>`）；
    * 无主终端与差异缓存（`shell/<dead_id>` 与 `storage/**/ses_*.json`，保留 `shell/global` 与 `storage/migration`）；
    * 运行日志（`log/*.log`，支持安全截断为 0 字节）。
  * 支持分项勾选并可选完成后执行 `VACUUM` 压缩数据库。
* **硬锁定安全护栏与防误恢复**
  * **永远只删除 OpenCode 数据库记录、搜索索引与内部缓存，绝不删除本地硬盘上的任何代码或项目文件夹。**
  * 跨区共享的 `snapshot/global/<hash>` 仅在所有存活项目与存活会话引用归零后才会清理。
  * 恢复任意备份前自动创建 `opencode_pre_restore_*.db` 后悔药快照，支持随时二次回滚。
* **极速异步探测与安全停服**
  * 使用 `tasklist` 异步前置预检与短期缓存（3 秒 TTL），避免刷新扫描卡顿。
  * 自动探测 `rune-opencode`、`ai.opencode.desktop` 与系统 `PATH` 中的后台服务并在写入前安全停服、完成后自动重启；若检测到 OpenCode 桌面端窗口占锁，会提示手动关闭而不会强杀。

## 快速上手

1. 直接双击 **`opencode-cleaner.exe`** 即可无黑框打开独立桌面软件窗口（重复双击将自动置顶唤醒已有窗口，不会多开冲突）。
2. 在 **A / B 区** 勾选待清理项目或目录，或点击 **“管理会话”** 精准清理单条对话；也可切至 **“孤儿与日志维护”** 标签页一键清理历史残留。
3. 点击右下角执行并在确认弹窗中核对清单（可勾选清理后自动 `VACUUM` 压缩）。
4. 关闭软件窗口后，后台进程会自动安全退出并清理临时窗口配置与单实例锁文件。

## 高级终端用法（可选）

因单文件版采用 `WINDOWS_GUI` 无黑框子系统，在 PowerShell 中查看命令文本输出时，请附加 `| Out-Host` 管道：

| 参数 | 说明 |
| :--- | :--- |
| `--db <路径>` | 指定自定义或导出的 `opencode.db` 完整路径（默认自动探测本机路径） |
| `--dry-run` | 仅执行只读扫描并打印 A/B 区清单、快照映射与孤儿体检，不修改任何数据 |
| `--gc` | 直接执行全局历史孤儿垃圾回收与运行日志截断 |
| `--cli` | 进入终端交互清理模式 |
| `--no-service` | 不自动停止或重启本机 OpenCode 后台服务（适合离线副本/沙盒测试） |
| `--no-browser` | 仅启动本地 GUI 服务，不自动弹出浏览器窗口（脚本/测试用） |
| `-h`, `--help` | 显示命令行帮助信息 |

```powershell
# 仅只读扫描并打印清单（不修改任何数据）
.\opencode-cleaner.exe --dry-run | Out-Host

# 指定自定义数据库路径直接打开图形界面
.\opencode-cleaner.exe --db "D:\path\to\opencode.db" --no-service

# 显示帮助信息
.\opencode-cleaner.exe --help | Out-Host
```

## 运行环境与常见问题

* **系统要求**：Windows 10 / 11（64 位），免安装，无需额外安装 Node.js 或其他运行库。
* **界面浏览器**：优先以 Microsoft Edge 或 Google Chrome 独立应用窗口模式打开；若两者均未安装，则自动回退到系统默认浏览器。
* **Windows SmartScreen 提示**：由于是无数字签名的开源/自编译单文件程序，首次运行若弹出“已保护你的电脑”，点击 **“更多信息 → 仍要运行”** 即可。
* **删除后如何反悔？**：切至 **“备份与恢复”** 标签页，选择对应时间点的 `opencode_backup_*.db` 或 `opencode_pre_restore_*.db` 点击 **“恢复此备份”** 即可。
* **为何 `C:\Users\<用户名>\.config\opencode` 标记为“重启会重建”？**：该目录属于 OpenCode 全局配置目录，即使清理，OpenCode 服务下次启动时仍会自动重新登记，快捷“全选 0 会话/系统目录”默认会跳过它。

## 开发、测试与构建（源码仓库）

环境要求：Node.js v26.4.0（内置 SQLite 3.53.2），零第三方依赖，无需 .NET 编译器。

```powershell
# 仅运行零依赖沙盒回归测试（临时数据严格位于 ./cache/test-sandbox/）
node --test tests/cleaner.test.cjs

# 一键执行：沙盒测试 -> 单文件 SEA 打包 -> PE Subsystem 改无黑框 -> 管道自检
powershell -ExecutionPolicy Bypass -File .\build.ps1
```
