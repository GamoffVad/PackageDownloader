# Загружает закреплённый Node.js для переносимой сборки. Запускать на машине с интернетом.
$ErrorActionPreference = 'Stop'
$runtimeDir = Join-Path (Split-Path $PSScriptRoot -Parent) 'Runtime'
$expected = '9c9245166b4a8e182e0b797da9c20136117ff24368eaff1fec8343a123c8db0e'
$target = Join-Path $runtimeDir 'node.exe'
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
$temporary = Join-Path $runtimeDir ('node-' + [guid]::NewGuid().ToString('N') + '.part')
try {
    Invoke-WebRequest -Uri 'https://nodejs.org/download/release/v22.23.3/win-x64/node.exe' -OutFile $temporary
    if ((Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash -ne $expected) {
        throw 'Контрольная сумма Node.js не совпала. Файл не установлен.'
    }
    Move-Item -LiteralPath $temporary -Destination $target -Force
    Write-Host "Node.js готов: $target"
}
finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
