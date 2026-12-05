@echo off
setlocal
if exist "%~dp0..\..\bin\harness.js" goto :run_local
where harness >nul 2>nul
if %ERRORLEVEL% EQU 0 goto :run_global
echo boring-harness: could not locate bin/harness.js 1>&2
exit /b 1

:run_local
node "%~dp0..\..\bin\harness.js" git-pre-commit %*
exit /b %ERRORLEVEL%

:run_global
harness git-pre-commit %*
exit /b %ERRORLEVEL%
