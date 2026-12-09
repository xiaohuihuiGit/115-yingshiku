@echo off
chcp 65001 >nul
title 115 影视库助手
cd /d "%~dp0"

rem 用系统 PATH 里的 node；没装会直接提示，方便看出环境问题
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 (
  echo   没找到 Node.js，请先安装 Node.js 18+ 并加入 PATH
  pause
  exit /b 1
)

rem 每次从源码生成唯一前端产物，确保 index.html 不会继续指向旧的 b/e/f 副本
"%NODE%" tools\build-frontend.js
if errorlevel 1 (
  echo   前端构建失败，服务没有启动。把上面的报错贴到 Issues。
  pause
  exit /b 1
)

rem 如果服务已经在跑，就直接开界面，不重复启动
netstat -ano | findstr ":7788" | findstr "LISTENING" >nul 2>&1
if %errorlevel%==0 (
  echo   服务已在运行，正在打开界面...
  start "" http://127.0.0.1:7788
  timeout /t 2 >nul
  exit /b
)

echo.
echo   ================================
echo    115 影视库助手
echo   ================================
echo    浏览器会自动打开，没打开就手动访问：
echo    http://127.0.0.1:7788
echo.
echo    关闭这个窗口 = 停止服务
echo.

:run
"%NODE%" server.js
echo.
echo   服务意外退出了，2 秒后自动重启 —— 成员不会突然打不开。
echo   （真想彻底停止：直接关掉这个黑窗口）
timeout /t 2 >nul
goto run
