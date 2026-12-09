$root = Split-Path -Parent $PSScriptRoot
$secret = Join-Path $root 'data\secrets\tunnel.json'
$exe = Join-Path $root 'tools\cloudflared.exe'
$out = Join-Path $root 'data\logs\tunnel.log'
$err = Join-Path $root 'data\logs\tunnel.err.log'

if (-not (Test-Path -LiteralPath $secret) -or -not (Test-Path -LiteralPath $exe)) { exit 1 }
if (Get-Process -Name cloudflared -ErrorAction SilentlyContinue) { exit 0 }

$cfg = Get-Content -LiteralPath $secret -Encoding utf8 -Raw | ConvertFrom-Json
Start-Process -FilePath $exe -ArgumentList @('tunnel', 'run', '--protocol', 'http2', '--token', $cfg.token) -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err
