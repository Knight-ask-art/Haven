# Only for a fresh GitHub-hosted VM. Never touch existing local accounts,
# user profiles, registry settings or the permissions of existing folders.
param([switch]$Child)
$ErrorActionPreference = 'Stop'

if ($Child) {
    $job = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'job.json') -Raw | ConvertFrom-Json
    $report = Join-Path $PSScriptRoot 'out'
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        if ($identity.User.Value -ne $job.sid -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'Expected the newly created non-administrator profile.'
        }
        # Start-Process can inherit the host's USERPROFILE even when a different
        # user's registry hive is loaded. Resolve the profile of this SID first.
        $profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($identity.User.Value)"
        $profilePath = Get-ItemPropertyValue -LiteralPath $profileKey -Name ProfileImagePath
        if (-not (Test-Path -LiteralPath $profilePath -PathType Container)) { throw 'Standard profile not loaded.' }
        if (-not (Split-Path -Leaf $profilePath).StartsWith($job.name, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'The standard account has no corresponding Unicode profile.'
        }
        $env:USERNAME = $job.name
        $env:USERPROFILE = $profilePath
        $env:HOMEDRIVE = $profilePath.Substring(0,2)
        $env:HOMEPATH = $profilePath.Substring(2)
        # Windows may cache a launching account's LOCALAPPDATA in the
        # inherited process environment. Resolve the interactive SID's own
        # known-folder settings (REG_EXPAND_SZ) against its loaded profile.
        $known = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders')
        if ($null -eq $known) { throw 'User shell folders are unavailable.' }
        try {
            foreach ($pair in @(@('APPDATA','AppData'), @('LOCALAPPDATA','Local AppData'))) {
                $folder = $pair[0]
                $raw = $known.GetValue($pair[1], $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                if (-not $raw) { throw "The new profile has no $folder setting." }
                $path = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($raw))
                if (-not $path.StartsWith($profilePath + '\', [StringComparison]::OrdinalIgnoreCase)) {
                    throw "The standard user's registry points $folder outside its profile."
                }
                [Environment]::SetEnvironmentVariable($folder, $path)
                [IO.Directory]::CreateDirectory($path) | Out-Null
            }
        } finally {
            $known.Dispose()
        }
        $env:RUNNER_ENVIRONMENT = $job.environment
        $env:RUNNER_TEMP = Join-Path $env:LOCALAPPDATA 'Temp\Haven #1 & 汉字'
        New-Item -ItemType Directory -Path $env:RUNNER_TEMP | Out-Null
        $env:TEMP = $env:TMP = $env:RUNNER_TEMP
        $env:PYTHONUTF8 = '1'
        & $job.python -I ./lifecycle.py --mode standard --source $job.sha --out $report --checkout ./app --packages ./packages *> "$report/child.log"
        exit $LASTEXITCODE
    } catch {
        $_.Exception.Message | Set-Content "$report/child.log"
        exit 1
    }
}

if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows' -or $env:MODE -ne 'standard') {
    throw 'Refusing to change accounts outside a fresh hosted Windows test.'
}
$name = '栖阅 测试' + [Guid]::NewGuid().ToString('N').Substring(0, 7)
$root = Join-Path $env:PUBLIC ('Haven-QA-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root, "$root/out", "$root/app/tools", "$root/app/后端/crates/haven-infrastructure/src/db" | Out-Null
Copy-Item -LiteralPath "$PSScriptRoot/lifecycle.py", "$PSScriptRoot/native_picker.py", $PSCommandPath -Destination $root
Copy-Item -LiteralPath "$env:RUNNER_TEMP/haven-packages" -Destination "$root/packages" -Recurse
Copy-Item -LiteralPath 'app/tools/haven.py' -Destination "$root/app/tools"
Copy-Item -LiteralPath 'app/后端/migrations' -Destination "$root/app/后端" -Recurse
Copy-Item -LiteralPath 'app/后端/crates/haven-infrastructure/src/db/migrations.rs' -Destination "$root/app/后端/crates/haven-infrastructure/src/db"
$secret = ConvertTo-SecureString ('Az9!' + [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(30))) -AsPlainText -Force
$account = New-LocalUser -Name $name -Password $secret -Description 'Temporary Haven installation test'
try {
    $sid = $account.SID.Value
    $job = @{ sid=$sid; name=$name; sha=$env:HAVEN_APPLICATION_COMMIT; environment=$env:RUNNER_ENVIRONMENT; python=(Get-Command python.exe).Source }
    $job | ConvertTo-Json | Set-Content "$root/job.json" -Encoding utf8
    & icacls.exe $root /grant "*${sid}:(OI)(CI)(RX)" | Out-Null
    if ($LASTEXITCODE) { throw 'Could not grant read access to the isolated installation files.' }
    & icacls.exe "$root/out" /grant "*${sid}:(OI)(CI)(M)" | Out-Null
    if ($LASTEXITCODE) { throw 'Could not grant write access to the isolated evidence folder.' }
    $credential = [PSCredential]::new("$env:COMPUTERNAME\$name", $secret)
    $proc = Start-Process -FilePath "$PSHOME/pwsh.exe" -WorkingDirectory $root -Credential $credential -LoadUserProfile -PassThru -Wait -ArgumentList '-NoProfile','-NonInteractive','-File','./standard-user.ps1','-Child'
    New-Item -ItemType Directory -Force -Path $env:EVIDENCE | Out-Null
    foreach ($file in Get-ChildItem -LiteralPath "$root/out" -File) {
        if ($file.LinkType -or $file.Name -notmatch '^(lifecycle\.json|[A-Za-z0-9-]+\.png)$') { continue }
        Copy-Item -LiteralPath $file.FullName -Destination $env:EVIDENCE
    }
    if ($proc.ExitCode -ne 0 -or -not (Test-Path -LiteralPath "$env:EVIDENCE/lifecycle.json")) {
        if (Test-Path -LiteralPath "$root/out/child.log") {
            Get-Content -LiteralPath "$root/out/child.log" -Tail 12 | ForEach-Object { Write-Host $_ }
        }
        throw "Ordinary-user installation test failed (exit $($proc.ExitCode))."
    }
} finally {
    Remove-LocalUser -SID $account.SID
    $secret.Dispose()
}
