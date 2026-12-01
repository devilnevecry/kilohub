@echo off
node "%~dp0..\..\bin\nk.js" store %*
if errorlevel 1 pause
