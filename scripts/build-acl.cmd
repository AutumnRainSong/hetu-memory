@echo off
setlocal
call "%HETU_VC_ENV%" >nul
if errorlevel 1 exit /b 3
cl /nologo /std:c17 /O2 /MT /GS /guard:cf /W4 /D_CRT_SECURE_NO_WARNINGS scripts\acl-fast.c /Fo"%~1.obj" /Fe"%~1" /link Advapi32.lib /DYNAMICBASE /NXCOMPAT
if errorlevel 1 exit /b 4
del "%~1.obj"
