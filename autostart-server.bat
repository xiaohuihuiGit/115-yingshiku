@echo off
cd /d "%~dp0"
set NO_OPEN=1
if not exist "data\logs" mkdir "data\logs"
"%~dp0tools\node.exe" server.js >> "data\logs\server-stdout.log" 2>&1