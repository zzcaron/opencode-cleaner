# OpenCode 项目清理管家（真·单文件无黑框版）一键构建脚本
$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RootDir

$OutDir = Join-Path $RootDir "opencode-cleaner"
if (-not (Test-Path $OutDir)) {
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}

$CacheDir = Join-Path $RootDir "cache"
if (-not (Test-Path $CacheDir)) {
    New-Item -ItemType Directory -Path $CacheDir -Force | Out-Null
}

$NodeVer = & node -v
Write-Host "当前 Node.js 版本: $NodeVer"

# 1. 运行零依赖沙盒回归测试（未通过则阻断构建）
$TestFile = Join-Path $RootDir "tests\cleaner.test.cjs"
if (Test-Path $TestFile) {
    Write-Host "正在运行沙盒回归测试 (tests\cleaner.test.cjs)..."
    & node --test $TestFile
    if ($LASTEXITCODE -ne 0) {
        throw "沙盒回归测试未通过，已阻断构建！退出码: $LASTEXITCODE"
    }
    Write-Host "✅ 沙盒回归测试全部通过！"
}

# 2. 清理旧产物（含旧版拆分的 cleaner-core.exe）
$OldCoreExe = Join-Path $OutDir "cleaner-core.exe"
if (Test-Path $OldCoreExe) {
    Remove-Item -LiteralPath $OldCoreExe -Force
}

$SingleExe = Join-Path $OutDir "opencode-cleaner.exe"
if (Test-Path $SingleExe) {
    Remove-Item -LiteralPath $SingleExe -Force
}

# 3. 构建单文件 SEA 可执行程序 opencode-cleaner.exe（内嵌 ui.html 资源）
Write-Host "正在构建单文件 opencode-cleaner.exe..."
$sw = [System.Diagnostics.Stopwatch]::StartNew()
& node --build-sea (Join-Path $RootDir "sea-config.json")
if ($LASTEXITCODE -ne 0) {
    throw "SEA 构建失败，退出码: $LASTEXITCODE"
}

# 4. 就地修改 PE 头 Subsystem: 3 (CONSOLE) -> 2 (WINDOWS_GUI)，消除双击黑框
Write-Host "正在将 PE Subsystem 切换为 WINDOWS_GUI (无黑框模式)..."
$patchScript = @"
const fs = require('node:fs');
const exePath = process.argv[1];
let fd;
for (let i = 0; i < 20; i++) {
  try {
    fd = fs.openSync(exePath, 'r+');
    break;
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') && i < 19) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      continue;
    }
    throw err;
  }
}
try {
  const dos = Buffer.alloc(64);
  fs.readSync(fd, dos, 0, 64, 0);
  if (dos.readUInt16LE(0) !== 0x5a4d) throw new Error('非法的 MZ 头');
  const peOffset = dos.readUInt32LE(0x3c);
  const peHead = Buffer.alloc(24 + 72);
  fs.readSync(fd, peHead, 0, peHead.length, peOffset);
  if (peHead.readUInt32LE(0) !== 0x00004550) throw new Error('非法的 PE 签名');
  const magic = peHead.readUInt16LE(24);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error('不支持的 OptionalHeader Magic: 0x' + magic.toString(16));
  const subOffset = peOffset + 24 + 68;
  const before = peHead.readUInt16LE(24 + 68);
  const next = Buffer.alloc(2);
  next.writeUInt16LE(2, 0);
  fs.writeSync(fd, next, 0, 2, subOffset);
  const verify = Buffer.alloc(2);
  fs.readSync(fd, verify, 0, 2, subOffset);
  const after = verify.readUInt16LE(0);
  if (after !== 2) throw new Error('PE Subsystem 校验失败: ' + after);
  console.log('PE_SUBSYSTEM_PATCHED:' + before + '->' + after);
} finally {
  fs.closeSync(fd);
}
"@
$patchOut = & node -e $patchScript $SingleExe
if ($LASTEXITCODE -ne 0) {
    throw "PE Subsystem 修改失败，退出码: $LASTEXITCODE"
}
Write-Host "  $patchOut"
$sw.Stop()

$SizeMB = [Math]::Round((Get-Item -LiteralPath $SingleExe).Length / 1MB, 2)
Write-Host ("✅ 构建成功: opencode-cleaner.exe ({0} MB，单文件无黑框版), 总耗时 {1:N2}s" -f $SizeMB, $sw.Elapsed.TotalSeconds)

# 5. 管道自检（GUI 子系统在无管道时静默，通过管道可正常读取 stdout）
$helpOut = (& $SingleExe --help | Out-String)
if ($LASTEXITCODE -ne 0 -or $helpOut -notmatch "OpenCode") {
    throw "opencode-cleaner.exe 自检失败，退出码: $LASTEXITCODE"
}
Write-Host "✅ 自检通过！可直接发布单个 opencode-cleaner.exe（或搭配 README.md）至 GitHub Releases。"
