# Source-checkout wrapper. No command strings, downloads, profile scans or policy changes.
$ErrorActionPreference = 'Stop'
# Preserve native exit codes even when the caller has enabled 7.3+ native exceptions.
$PSNativeCommandUseErrorActionPreference = $false
$entry = Join-Path $PSScriptRoot 'haven.py'
$allow = $env:PYLAUNCHER_ALLOW_INSTALL
$always = $env:PYLAUNCHER_ALWAYS_INSTALL
$auto = $env:PYTHON_MANAGER_AUTOMATIC_INSTALL
try {
    Remove-Item Env:PYLAUNCHER_ALLOW_INSTALL -ErrorAction SilentlyContinue
    Remove-Item Env:PYLAUNCHER_ALWAYS_INSTALL -ErrorAction SilentlyContinue
    $env:PYTHON_MANAGER_AUTOMATIC_INSTALL = 'false'
    foreach ($name in @('python.exe', 'py.exe')) {
        $candidates = @(Get-Command $name -CommandType Application -All -ErrorAction SilentlyContinue)
        foreach ($app in $candidates) {
            if ($app.Source -match '(?i)[\\/]WindowsApps[\\/](?:python(?:3(?:\.\d+)?)?|py)\.exe$') { continue }
            $prefixArgs = @()
            if ($name -eq 'py.exe') { $prefixArgs = @('-3') }
            # Ignore site/user Python config during the version probe; never request installation.
            & $app.Source @prefixArgs -I -S -c 'import sys;sys.exit(0 if sys.version_info >= (3,11) else 3)' 1>$null 2>$null
            if ($LASTEXITCODE -ne 0) { continue }
            & $app.Source @prefixArgs $entry @args
            exit $LASTEXITCODE
        }
    }
} finally {
    $env:PYLAUNCHER_ALLOW_INSTALL = $allow
    $env:PYLAUNCHER_ALWAYS_INSTALL = $always
    $env:PYTHON_MANAGER_AUTOMATIC_INSTALL = $auto
}
if ($args -contains '--json') {
    [Console]::Out.WriteLine('{"schemaVersion":2,"cliVersion":2,"command":"launcher","status":"blocked","phase":"launcher","error":"python-missing","exitCode":3}')
} else {
    [Console]::Error.WriteLine('Python 3.11+ not found. Run an existing Python executable with tools/haven.py.')
}
exit 3
