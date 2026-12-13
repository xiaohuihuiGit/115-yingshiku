@echo off
cd /d "%~dp0"
if not exist "data\logs" mkdir "data\logs"
for /f "delims=" %%i in ('"%~dp0tools\node.exe" -e "process.stdout.write(require('./data/secrets/tunnel.json').token)"') do set "TOKEN=%%i"
if "%TOKEN%"=="" exit /b 1
"%~dp0tools\cloudflared.exe" tunnel --no-autoupdate --protocol http2 --metrics 127.0.0.1:20241 run --token %TOKEN% >> "data\logs\tunnel.log" 2>&1