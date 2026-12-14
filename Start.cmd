@echo off
setlocal
pushd "%~dp0"
if exist "runtime\node.exe" (
  "runtime\node.exe" --experimental-transform-types scripts\hetu.mjs
) else (
  where node >nul 2>&1 || (echo Install Node.js 24 LTS first. & pause & exit /b 1)
  if not exist "node_modules\ajv" call npm install
  node --experimental-transform-types scripts\hetu.mjs
)
popd
pause
