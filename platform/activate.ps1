# Kilohub CLI for this PowerShell session
$dir = Join-Path $PSScriptRoot 'windows'
$env:Path = [IO.Path]::GetFullPath($dir) + ';' + $env:Path
Write-Host 'Kilohub CLI ready: kilo (choose an account), kilo1..kilo5'
