' Kilohub one-click launcher (Windows, no console window)
' bin/launch.js handles: second instance, real port, health check, browser.
Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Dim scriptDir
scriptDir = fso.GetParentFolderName(fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName)))

Dim cmd
cmd = "cmd /c cd /d """ & scriptDir & """ && node bin\launch.js"
WshShell.Run cmd, 0, False
