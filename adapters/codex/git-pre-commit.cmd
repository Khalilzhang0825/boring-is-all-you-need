@echo off
setlocal
if exist "%~dp0..\..\bin\harness.js" (
  node "%~dp0..\..\bin\harness.js" git-pre-commit %*
  exit /b %ERRORLEVEL%
)
where harness >nul 2>nul && (
  harness git-pre-commit %*
  exit /b %ERRORLEVEL%
)
echo boring-harness: could not locate bin/harness.js 1>&2
exit /b 1
