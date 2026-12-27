@echo off
setlocal
pushd "%~dp0"
if exist "HeTu.exe" (
  start "" "%~dp0HeTu.exe"
  popd
  exit /b
)
where node >nul 2>&1 || (echo Install Node.js 24 LTS first. & pause & exit /b 1)
if not exist "node_modules\ajv" call npm install
node --disable-warning=ExperimentalWarning --experimental-transform-types scripts\hetu.mjs --recent
popd
pause
