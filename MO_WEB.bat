@echo off
title So Chung - Money-Rust Local Server
cd /d "%~dp0"
where node >nul 2>nul
if %ERRORLEVEL%==0 (
  node backend\server\start-web.mjs
  goto :end
)
if exist "D:\node.exe" (
  "D:\node.exe" backend\server\start-web.mjs
  goto :end
)
echo Khong tim thay Node.js de mo may chu cuc bo.
pause
:end
