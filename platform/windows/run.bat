@echo off
cd /d "%~dp0"
node "%~dp0..\..\app\bin\nk.js" run %*
