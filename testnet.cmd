@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "NODE=%~dp0node_modules\node-win-x64\bin\node.exe"
if not exist "%NODE%" set "NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" set "NODE=node.exe"
"%NODE%" scripts\unified-testnet.mjs
if errorlevel 1 pause
