@echo off
setlocal
pushd "%~dp0.." || exit /b 1
call npm run apply:wsl -- %*
set "rc=%errorlevel%"
popd
pause
exit /b %rc%
