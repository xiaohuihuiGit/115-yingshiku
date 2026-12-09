@echo off
chcp 65001 >nul
title IPv6 check - 115 hub
cd /d "%~dp0"
node tools\v6-status.js
echo.
pause
