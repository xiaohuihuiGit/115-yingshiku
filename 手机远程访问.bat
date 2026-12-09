@echo off
chcp 65001 >nul
cd /d %~dp0
title 115 影视库助手 - 手机远程访问
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 没找到 Node.js，请先安装 Node.js 18+ 并加入 PATH
  pause
  exit /b 1
)

for /f "delims=" %%i in ('"%NODE%" -e "process.stdout.write(require('./data/secrets/tunnel.json').host||'')"') do set "TUNNEL_HOST=%%i"
if "%TUNNEL_HOST%"=="" set "TUNNEL_HOST=（未配置隧道域名，请检查 data\secrets\tunnel.json）"

echo ============================================================
echo   外网访问（固定域名，手机上直接用浏览器打开）
echo ============================================================
echo.
echo   手机 / 公司电脑 / 任何网络，打开这个地址：
echo.
echo       https://%TUNNEL_HOST%
echo.
echo   第一次打开会要「访问密码」，输一次浏览器就记住了。
echo   这个窗口要保持开着，关掉隧道就断了；地址是固定的，不会变。
echo   另外「启动.bat」那个窗口也要开着（那是网站本体）。
echo   这个窗口要保持开着，关掉外网就断了。
echo.
echo ------------------------------------------------------------
echo.

if not exist "tools\cloudflared.exe" (
  echo [错误] 找不到 tools\cloudflared.exe
  echo 请确认没有删掉 tools 文件夹。
  pause
  exit /b 1
)

for /f "delims=" %%i in ('"%NODE%" -e "process.stdout.write(require('./data/secrets/tunnel.json').token)"') do set "TUNNEL_TOKEN=%%i"
if "%TUNNEL_TOKEN%"=="" (
  echo [错误] 读不到隧道凭据 data\secrets\tunnel.json
  pause
  exit /b 1
)
if not exist "data\logs" mkdir "data\logs"
rem 默认 HTTP/2（TCP）：晚高峰跨境链路 UDP 丢包明显，TCP 更稳。
rem 需要 QUIC 时，在启动前执行 set TUNNEL_PROTOCOL=quic
if "%TUNNEL_PROTOCOL%"=="" set "TUNNEL_PROTOCOL=http2"
tools\cloudflared.exe tunnel --no-autoupdate --protocol %TUNNEL_PROTOCOL% --metrics 127.0.0.1:20241 run --token %TUNNEL_TOKEN% > data\logs\tunnel.log 2>&1

echo.
echo 隧道已停止。按任意键关闭。
pause
