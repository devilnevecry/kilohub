@echo off
node "%~dp0..\..\bin\install.js" %*
if errorlevel 1 pause
