@echo off
rem WorkBuddy Claude Code proxy launcher
rem 前提：已安装并登录 WorkBuddy 桌面端；已安装 Node.js >= 22
cd /d "%~dp0"
node proxy.mjs
pause
