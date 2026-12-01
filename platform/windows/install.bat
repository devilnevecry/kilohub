@echo off
node "%~dp0..\..\app\bin\install.js" %*
if errorlevel 1 pause
