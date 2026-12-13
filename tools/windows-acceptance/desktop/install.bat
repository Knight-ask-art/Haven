@echo off
setlocal
cd /d C:\OEM
if not exist C:\OEM\guest.ps1 exit /b 2
rem FirstLogonCommands must return before Explorer becomes ready.
start "" /min "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File C:\OEM\guest.ps1
exit /b %ERRORLEVEL%
