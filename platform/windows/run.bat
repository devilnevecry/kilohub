@echo off
cd /d "%~dp0"
node "%~dp0..\..\bin\nk.js" run %*
