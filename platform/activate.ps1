# Kilohub CLI для текущей сессии PowerShell (без сохранения абсолютных путей)
$dir = Join-Path $PSScriptRoot 'windows'
$env:Path = [IO.Path]::GetFullPath($dir) + ';' + $env:Path
Write-Host 'Kilohub CLI доступен: kilo (выбор), kilo1..kilo5'
