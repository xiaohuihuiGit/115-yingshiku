@echo off
chcp 65001 >nul
setlocal EnableExtensions
title 115 影视库 - 防火墙收紧（只允许内网/专用网络）

net session >nul 2>&1
if errorlevel 1 (
  echo.
  echo   需要管理员权限。
  echo   请右键这个 remote-setup.bat，选择「以管理员身份运行」。
  echo.
  pause
  exit /b 1
)

echo 正在收紧 115 影视库的 Windows 防火墙规则...
echo.

rem 1) 兼容安装包/旧版自动创建的「115影视库 7788」等规则：只保留专用/域网络
for %%P in (7788 7789 7790) do netsh advfirewall firewall set rule name="115影视库 %%P" new profile=domain,private action=allow >nul 2>&1

rem 2) 先删本脚本以前建过的同名规则，重复运行也安全
netsh advfirewall firewall delete rule name="115-yingshiku-允许内网" >nul 2>&1
netsh advfirewall firewall delete rule name="115-yingshiku-发现-允许内网" >nul 2>&1
netsh advfirewall firewall delete rule name="115-yingshiku-拦截公网-TCP" >nul 2>&1
netsh advfirewall firewall delete rule name="115-yingshiku-拦截公网-UDP" >nul 2>&1

rem 3) 只让「专用/域」访问 7788/7789 (HTTP/HTTPS) 和 7790 (局域网发现 UDP)
netsh advfirewall firewall add rule name="115-yingshiku-允许内网" dir=in action=allow protocol=TCP localport=7788,7789 profile=private,domain >nul
if errorlevel 1 goto fail
netsh advfirewall firewall add rule name="115-yingshiku-发现-允许内网" dir=in action=allow protocol=UDP localport=7790 profile=private,domain >nul
if errorlevel 1 goto fail

rem 4) 公用网络明确拦截（阻止规则优先于允许规则，覆盖 Node.js 程序自动放行）
netsh advfirewall firewall add rule name="115-yingshiku-拦截公网-TCP" dir=in action=block protocol=TCP localport=7788,7789 profile=public >nul
if errorlevel 1 goto fail
netsh advfirewall firewall add rule name="115-yingshiku-拦截公网-UDP" dir=in action=block protocol=UDP localport=7790 profile=public >nul
if errorlevel 1 goto fail

echo 已设置：7788/7789 (TCP) 和 7790 (UDP) 只对「专用/域」网络开放，公用网络入站已拦截。
echo 如果手机连不上：确认电脑当前网络设置为「专用网络」，再检查路由器是否开了客户端隔离。
echo.
pause
exit /b 0

:fail
echo.
echo 写入防火墙规则失败，请确认是「以管理员身份运行」，然后重试。
echo.
pause
exit /b 1