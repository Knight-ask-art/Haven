param([Parameter(Mandatory=$true)][string]$Application,
      [Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Output | Out-Null
$webviews = @(
  Get-ChildItem 'C:\Program Files (x86)\Microsoft\EdgeWebView\Application\*\msedgewebview2.exe' -ErrorAction SilentlyContinue
  Get-ChildItem 'C:\Program Files\Microsoft\EdgeWebView\Application\*\msedgewebview2.exe' -ErrorAction SilentlyContinue
) | Sort-Object { [version]$_.VersionInfo.FileVersion } -Descending
if (!$webviews) { throw 'WebView2 runtime is absent; native acceptance cannot run.' }
$version = $webviews[0].VersionInfo.FileVersion
$driverRoot = Join-Path $env:RUNNER_TEMP 'haven-edge-driver'
New-Item -ItemType Directory -Force -Path $driverRoot | Out-Null
$archive = Join-Path $driverRoot 'driver.zip'
Invoke-WebRequest "https://msedgedriver.microsoft.com/$version/edgedriver_win64.zip" -OutFile $archive
Expand-Archive -LiteralPath $archive -DestinationPath $driverRoot -Force
$driver = Join-Path $driverRoot 'msedgedriver.exe'
$signature = Get-AuthenticodeSignature $driver
if ($signature.Status -ne 'Valid') { throw 'Microsoft Edge driver signature validation failed.' }
@{
  os = (Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version,BuildNumber)
  webview2 = $version
  edgeDriverSha256 = (Get-FileHash $driver -Algorithm SHA256).Hash.ToLowerInvariant()
  applicationSha256 = (Get-FileHash $Application -Algorithm SHA256).Hash.ToLowerInvariant()
  sourceCommit = '6840a69bfcbe1ee9b1cbd7e432d89479220858d7'
} | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $Output 'windows-environment.json') -Encoding utf8
python "$PSScriptRoot/native_smoke.py" --application $Application --edge-driver $driver --output $Output
exit $LASTEXITCODE
