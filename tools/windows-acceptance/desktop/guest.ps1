$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$OemRoot = 'C:\OEM'
$RunId = 'upgrade-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$RunTemp = $null
$ResultsDir = $null
$SourceSha = $null
$ExpectedMajor = $null
$Mode = $null
$LifecycleResult = 'not-run'
$LifecycleExitCode = $null
$WebViewBefore = @()
$WebViewAfter = @()
$RunError = $null
$ShareTarget = $null
$ShareStatus = 'not-attempted'
$ExitCode = 1
$OsFacts = [ordered]@{
  architecture = 'unknown'
  processorArchitecture = 'unknown'
  osCaption = 'unknown'
  osVersion = 'unknown'
  osBuild = 'unknown'
  editionId = 'unknown'
  computerManufacturer = 'unknown'
  computerModel = 'unknown'
}
$PythonFacts = [ordered]@{
  version = 'unknown'
  architecture = 'unknown'
  sqliteVersion = 'unknown'
}

$VisualCpp = [ordered]@{
  before = @()
  after = @()
  provisionedForLegacy = $false
  sha256 = $null
  signer = $null
  installerExit = $null
}

function Get-VisualCppVersions {
  foreach ($name in @('vcruntime140.dll','vcruntime140_1.dll')) {
    $path = Join-Path ([Environment]::SystemDirectory) $name
    if (Test-Path -LiteralPath $path -PathType Leaf) {
      $name + '=' + [Diagnostics.FileVersionInfo]::GetVersionInfo($path).FileVersion
    }
  }
}

function Prepare-LegacyRuntime {
  $script:VisualCpp.before = @(Get-VisualCppVersions)
  if ($Mode -ne 'upgrade' -or $VisualCpp.before.Count -eq 2) { return }
  $path = Join-Path $OemRoot 'legacy\VC_redist.x64.exe'
  $script:VisualCpp.sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  if ($VisualCpp.sha256 -ine 'cc0ff0eb1dc3f5188ae6300faef32bf5beeba4bdd6e8e445a9184072096b713b') {
    throw 'Visual C++ redistributable SHA-256 mismatch'
  }
  $signature = Get-AuthenticodeSignature -FilePath $path
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|, )CN=Microsoft Corporation(,|$)') {
    throw "Visual C++ redistributable is not signed by Microsoft or not trusted ($($signature.Status))"
  }
  $script:VisualCpp.signer = $signature.SignerCertificate.Subject
  $runtime = Start-Process -Wait -PassThru -FilePath $path -ArgumentList '/install','/quiet','/norestart'
  $script:VisualCpp.installerExit = $runtime.ExitCode
  $script:VisualCpp.after = @(Get-VisualCppVersions)
  if ($runtime.ExitCode -notin @(0,3010) -or $VisualCpp.after.Count -ne 2) {
    throw "Legacy VC++ prerequisites were not installed ($($runtime.ExitCode))"
  }
  $script:VisualCpp.provisionedForLegacy = $true
}

function Get-ErrorText([object]$ErrorRecord) {
  $text = [string]$ErrorRecord.Exception.Message
  $text = ($text -replace '[\r\n\t]+', ' ').Trim()
  if ($text.Length -gt 700) { $text = $text.Substring(0, 700) }
  return $text
}

function Get-WebView2Versions {
  $roots = @(
    (Join-Path $env:ProgramFiles 'Microsoft\EdgeWebView\Application'),
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\EdgeWebView\Application')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) }
  $items = foreach ($root in $roots) {
    Get-ChildItem -LiteralPath $root -Filter 'msedgewebview2.exe' -File -Recurse -ErrorAction SilentlyContinue |
      ForEach-Object {
        $version = $_.VersionInfo.FileVersion
        if ($version) { $version }
      }
  }
  return @($items | Sort-Object { try { [version]$_ } catch { [version]'0.0' } } -Unique)
}

function Get-EnvironmentFacts {
  $windows = Get-CimInstance Win32_OperatingSystem
  $registry = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $system = Get-CimInstance Win32_ComputerSystem
  $processor = Get-CimInstance Win32_Processor | Select-Object -First 1
  $build = [string]$registry.CurrentBuildNumber
  if ($null -ne $registry.UBR) { $build += '.' + [string]$registry.UBR }
  $architecture = 'x64'
  if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or [int]$processor.AddressWidth -ne 64) {
    $architecture = [string]$env:PROCESSOR_ARCHITECTURE
  }
  return [ordered]@{
    architecture = $architecture
    processorArchitecture = [string]$env:PROCESSOR_ARCHITECTURE
    osCaption = [string]$windows.Caption
    osVersion = [string]$windows.Version
    osBuild = $build
    editionId = [string]$registry.EditionID
    computerManufacturer = [string]$system.Manufacturer
    computerModel = [string]$system.Model
  }
}

function Assert-InteractiveDesktop {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  if ($identity.IsSystem) { throw '必须从已登录的桌面用户启动；当前身份是 SYSTEM。' }
  if (-not [Environment]::UserInteractive) { throw '当前进程不是交互式 Windows 桌面会话。' }
  $session = (Get-Process -Id $PID).SessionId
  if ($session -eq 0) { throw '拒绝在 Session 0 运行；请从已登录桌面打开 install.bat。' }
  $explorers = @(Get-Process -Name explorer -IncludeUserName -ErrorAction SilentlyContinue |
    Where-Object { $_.SessionId -eq $session -and $_.UserName -eq $identity.Name })
  if ($explorers.Count -lt 1) { throw '当前用户没有同一交互会话中的 explorer.exe；等待真实桌面登录后再运行。' }
  $activeUser = (Get-CimInstance Win32_ComputerSystem).UserName
  if (-not $activeUser -or $activeUser -ine $identity.Name) {
    throw 'Windows 当前登录桌面用户与此脚本进程身份不一致。'
  }
  return @{ sessionId = $session; explorerCount = $explorers.Count }
}

function Read-GuestRequest {
  $script:SourceSha = [IO.File]::ReadAllText((Join-Path $OemRoot 'source.txt'), [Text.Encoding]::UTF8).Trim()
  $script:Mode = [IO.File]::ReadAllText((Join-Path $OemRoot 'mode.txt'), [Text.Encoding]::ASCII).Trim()
  if ($Mode -notin @('upgrade', 'native')) { throw 'Unsupported desktop scenario' }
  $script:ExpectedMajor = [IO.File]::ReadAllText((Join-Path $OemRoot 'expected.txt'), [Text.Encoding]::UTF8).Trim()
  if ($SourceSha -notmatch '^[0-9a-fA-F]{40}$') { throw 'source.txt 必须是完整 40 位十六进制提交 SHA。' }
  $script:SourceSha = $SourceSha.ToLowerInvariant()
  if ($ExpectedMajor -notin @('10', '11')) { throw 'expected.txt 只能写 10 或 11。' }

}

function Expand-GuestInputs {
  $archive = Join-Path $OemRoot 'inputs.zip'
  $expected = [IO.File]::ReadAllText((Join-Path $OemRoot 'inputs.sha'), [Text.Encoding]::ASCII)
  if ($expected -cnotmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $expected) {
    throw 'OEM input archive failed integrity verification'
  }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($archive, $OemRoot)
}

function Assert-Inputs {
  $required = @(
    (Join-Path $OemRoot 'python\python.exe'),
    (Join-Path $OemRoot 'legacy\Haven_0.1.0_x64-setup.exe'),
    (Join-Path $OemRoot 'candidate\packages.json'),
    (Join-Path $OemRoot 'candidate\Haven-0.1.1-X64-candidate.exe'),
    (Join-Path $OemRoot 'candidate\Haven-0.1.1-X64-candidate.msi'),
    (Join-Path $OemRoot 'tools\windows-acceptance\lifecycle.py'),
    (Join-Path $OemRoot 'tools\haven.py'),
    (Join-Path $OemRoot '后端\crates\haven-infrastructure\src\db\migrations.rs')
  )
  foreach ($path in $required) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "OEM 输入文件缺失：$(Split-Path -Leaf $path)" }
  }
  foreach ($relative in @('后端\migrations')) {
    if (-not (Test-Path -LiteralPath (Join-Path $OemRoot $relative) -PathType Container)) {
      throw "OEM 产品迁移目录缺失：$relative"
    }
  }

  $lifecycleText = [IO.File]::ReadAllText((Join-Path $OemRoot 'tools\windows-acceptance\lifecycle.py'), [Text.Encoding]::UTF8)
  if ($lifecycleText -notmatch '--disposable-guest') {
    throw 'lifecycle.py 缺少经批准的 --disposable-guest 安全入口；不会伪造 github-hosted 环境变量。'
  }
  $cliText = [IO.File]::ReadAllText((Join-Path $OemRoot 'tools\haven.py'), [Text.Encoding]::UTF8)
  if ($cliText -notmatch 'migration_registry') { throw 'tools\haven.py 缺少 migration_registry，无法核验升级迁移历史。' }

  $manifest = Get-Content -LiteralPath (Join-Path $OemRoot 'candidate\packages.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ([string]$manifest.source -ine $SourceSha) { throw 'candidate\packages.json source 与 source.txt 不匹配。' }
  if ([string]$manifest.profile -cne 'release' -or $manifest.signed -ne $false) {
    throw 'candidate 包元数据不是预期的未签名 release 测试包。'
  }

  $python = Join-Path $OemRoot 'python\python.exe'
  $probeCode = 'import json,platform,sqlite3,sys,pywinauto,comtypes,win32api,reportlab,PIL; print(json.dumps({"version":platform.python_version(),"architecture":platform.architecture()[0],"sqliteVersion":sqlite3.sqlite_version,"pointerBits":8*__import__("struct").calcsize("P")}))'
  $probeFile = Join-Path $RunTemp 'probe.py'
  [IO.File]::WriteAllText($probeFile, $probeCode, [Text.Encoding]::ASCII)
  # Windows PowerShell 5.1 wraps redirected native stderr as ErrorRecord.
  # Keep dependency warnings as evidence and fail on exit status or bad JSON.
  $probe = [Diagnostics.Process]::new()
  $probe.StartInfo.FileName = $python
  $probe.StartInfo.Arguments = Quote-ProcessArgument $probeFile
  $probe.StartInfo.UseShellExecute = $false
  $probe.StartInfo.CreateNoWindow = $true
  $probe.StartInfo.RedirectStandardOutput = $true
  $probe.StartInfo.RedirectStandardError = $true
  if (-not $probe.Start()) { throw 'Could not start Python runtime probe' }
  $probeOutput = $probe.StandardOutput.ReadToEndAsync()
  $probeError = $probe.StandardError.ReadToEndAsync()
  if (-not $probe.WaitForExit(120000)) {
    $probe.Kill()
    throw 'OEM Python runtime probe timed out'
  }
  $reason = ([string]$probeError.Result).Trim()
  if ($reason.Length -gt 520) { $reason = $reason.Substring($reason.Length - 520) }
  $script:PythonFacts['diagnostics'] = $reason
  if ($probe.ExitCode -ne 0) {
    throw "OEM Python 依赖检查失败（exit=$($probe.ExitCode)）。$reason"
  }
  $pythonJson = ([string]$probeOutput.Result).Trim() | ConvertFrom-Json
  if ([string]$pythonJson.version -notlike '3.12.*' -or [int]$pythonJson.pointerBits -ne 64) {
    throw 'OEM Python 必须是 64 位 Python 3.12。'
  }
  $script:PythonFacts.version = [string]$pythonJson.version
  $script:PythonFacts.architecture = [string]$pythonJson.architecture
  $script:PythonFacts.sqliteVersion = [string]$pythonJson.sqliteVersion
}

function Assert-ExpectedWindows {
  if ($OsFacts.architecture -ne 'x64') { throw "Windows 架构不是 x64：$($OsFacts.processorArchitecture)" }
  if ($OsFacts.osCaption -notmatch "Windows $ExpectedMajor Enterprise Evaluation") {
    throw "实际 Windows 不是预期的 Windows $ExpectedMajor Enterprise Evaluation。"
  }
  if ($OsFacts.editionId -notmatch '^EnterpriseEval') { throw 'Windows EditionID 不是 Enterprise Evaluation。' }
}

function Quote-ProcessArgument([string]$value) {
  # All inputs are literal flags, a SHA, or dedicated non-root paths.
  if ($value.Contains('"') -or $value.EndsWith('\')) { throw 'Invalid guest argument' }
  return '"' + $value + '"'
}

function Invoke-Lifecycle {
  $lifecycle = Join-Path $OemRoot 'tools\windows-acceptance\lifecycle.py'
  $python = Join-Path $OemRoot 'python\python.exe'
  $legacy = Join-Path $OemRoot 'legacy\Haven_0.1.0_x64-setup.exe'
  $candidate = Join-Path $OemRoot 'candidate'
  $checkout = $OemRoot
  $arguments = @(
    $lifecycle, '--mode', $Mode, '--source', $SourceSha,
    '--out', $ResultsDir, '--legacy', $legacy,
    '--packages', $candidate, '--checkout', $checkout, '--disposable-guest'
  )
  $processInfo = [Diagnostics.ProcessStartInfo]::new()
  $processInfo.FileName = $python
  $processInfo.WorkingDirectory = $OemRoot
  $processInfo.Arguments = (($arguments | ForEach-Object { Quote-ProcessArgument ([string]$_) }) -join ' ')
  $processInfo.UseShellExecute = $false
  $processInfo.RedirectStandardError = $true
  $processInfo.StandardErrorEncoding = [Text.Encoding]::UTF8
  $processInfo.CreateNoWindow = $true
  $processInfo.EnvironmentVariables['PYTHONUTF8'] = '1'
  $processInfo.EnvironmentVariables['RUNNER_TEMP'] = $RunTemp
  $processInfo.EnvironmentVariables['HAVEN_DISPOSABLE_DESKTOP'] = $SourceSha
  $processInfo.EnvironmentVariables['PYTHONDONTWRITEBYTECODE'] = '1'
  [void]$processInfo.EnvironmentVariables.Remove('RUNNER_ENVIRONMENT')

  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $processInfo
  if (-not $process.Start()) { throw '无法启动 OEM Python 生命周期进程。' }
  $stderr = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit(1200000)) {
    & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F | Out-Null
    [void]$process.WaitForExit(15000)
    $script:LifecycleExitCode = 124
    throw '生命周期超过 20 分钟上限，已终止本次测试进程树。'
  }
  $script:LifecycleExitCode = $process.ExitCode
  $json = Join-Path $ResultsDir 'lifecycle.json'
  if (Test-Path -LiteralPath $json -PathType Leaf) {
    try {
      $document = Get-Content -LiteralPath $json -Raw -Encoding UTF8 | ConvertFrom-Json
      $script:LifecycleResult = [string]$document.result
    } catch { $script:LifecycleResult = 'invalid-json' }
  }
  if ($process.ExitCode -ne 0 -or $LifecycleResult -ne 'pass') {
    $reason = ([string]$stderr.Result).Trim()
    if ($reason.Length -gt 360) { $reason = $reason.Substring($reason.Length - 360) }
    throw "lifecycle.py 未通过（exit=$LifecycleExitCode, result=$LifecycleResult）。$reason"
  }
}

function Resolve-ResultsShare([int]$attempts = 30) {
  $roots = @('\\host.lan\Data', '\\host.lan\Data\', 'Z:\')
  for ($attempt = 1; $attempt -le $attempts; $attempt++) {
    foreach ($root in $roots) {
      try {
        if (-not [IO.Directory]::Exists($root)) { continue }
        $target = Join-Path $root 'HavenResults'
        [void][IO.Directory]::CreateDirectory($target)
        if ([IO.Directory]::Exists($target)) { return $target }
      } catch { }
    }
    Start-Sleep -Seconds 3
  }
  return $null
}

function Copy-GeneratedResults([string]$target) {
  $files = @()
  if ($ResultsDir -and (Test-Path -LiteralPath $ResultsDir -PathType Container)) {
    $files = @(Get-ChildItem -LiteralPath $ResultsDir -File | Where-Object { $_.Extension -in @('.json', '.png') })
  }
  foreach ($file in $files) {
    $copied = $false
    for ($attempt = 1; $attempt -le 20; $attempt++) {
      try {
        Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $target $file.Name) -Force
        $copied = $true
        break
      } catch {
        Start-Sleep -Seconds 2
        $newTarget = Resolve-ResultsShare 1
        if ($newTarget) { $target = $newTarget }
      }
    }
    if (-not $copied) { throw "SMB 结果复制失败：$($file.Name)（20 次重试）。" }
  }
  return $target
}

$DesktopFacts = $null
try {
  $userTemp = [IO.Path]::GetTempPath()
  $RunTemp = Join-Path $userTemp ('HavenGuest-' + [guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($RunTemp)
  $ResultsDir = Join-Path $RunTemp 'results'
  [void][IO.Directory]::CreateDirectory($ResultsDir)

  Read-GuestRequest
  $OsFacts = Get-EnvironmentFacts
  $WebViewBefore = @(Get-WebView2Versions)
  $deadline = (Get-Date).AddMinutes(4)
  do {
    try { $DesktopFacts = Assert-InteractiveDesktop }
    catch {
      if ((Get-Date) -ge $deadline) { throw }
      Start-Sleep -Seconds 3
    }
  } while (-not $DesktopFacts)
  Assert-ExpectedWindows
  Expand-GuestInputs
  Assert-Inputs
  Prepare-LegacyRuntime
  Invoke-Lifecycle
  $WebViewAfter = @(Get-WebView2Versions)
  if ($WebViewAfter.Count -eq 0) { throw '升级完成但未检测到 WebView2 Evergreen runtime。' }
  $ExitCode = 0
} catch {
  $RunError = Get-ErrorText $_
  if (-not $LifecycleResult -or $LifecycleResult -eq 'not-run') { $LifecycleResult = 'fail' }
  $ExitCode = 1
} finally {
  $WebViewAfter = @(Get-WebView2Versions)
  $VisualCpp.after = @(Get-VisualCppVersions)
  $status = [ordered]@{
    visualCpp = $VisualCpp
    schemaVersion = 1
    completed = $true
    result = $(if ($ExitCode -eq 0) { 'pass' } else { 'fail' })
    mode = $Mode
    runId = $RunId
    source = $SourceSha
    expectedWindowsMajor = $ExpectedMajor
    os = $OsFacts
    webView2 = [ordered]@{ before = $WebViewBefore; after = $WebViewAfter }
    python = $PythonFacts
    lifecycle = [ordered]@{ result = $LifecycleResult; exitCode = $LifecycleExitCode }
    desktop = $(if ($DesktopFacts) { $DesktopFacts } else { 'not-verified' })
    error = $RunError
    share = [ordered]@{ status = 'pending'; destination = 'HavenResults' }
    finishedUtc = (Get-Date).ToUniversalTime().ToString('o')
  }
  $localStatus = $null
  if ($RunTemp) {
    $localStatus = Join-Path $RunTemp 'status.json'
    $status | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $localStatus -Encoding UTF8
    try {
      $target = Resolve-ResultsShare 30
      if (-not $target) { throw 'SMB 共享目录在 30 次重试后仍不可用。' }
      $target = Copy-GeneratedResults $target
      $status.share.status = 'published'
      $status | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $localStatus -Encoding UTF8
      $statusTemp = Join-Path $target 'status.tmp.json'
      Copy-Item -LiteralPath $localStatus -Destination $statusTemp -Force
      Move-Item -LiteralPath $statusTemp -Destination (Join-Path $target 'status.json') -Force
      $ShareStatus = 'published'
    } catch {
      $ShareStatus = 'failed'
      $status.share.status = 'failed'
      $RunError = $(if ($RunError) { "$RunError; " } else { '' }) + (Get-ErrorText $_)
      if ($RunError.Length -gt 1000) { $RunError = $RunError.Substring(0, 1000) }
      $status.error = $RunError
      $status | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $localStatus -Encoding UTF8
    }
  }
}

if ($ExitCode -ne 0 -or $ShareStatus -ne 'published') { exit 1 }
exit 0
