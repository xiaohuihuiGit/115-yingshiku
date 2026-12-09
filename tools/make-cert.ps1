# 重新生成本机 HTTPS 自签证书（换路由器 / IP 变了以后跑一次，然后重启服务）
#   用法：右键「使用 PowerShell 运行」，或 powershell -ExecutionPolicy Bypass -File tools\make-cert.ps1
# 产物：data\secrets\https\privkey.pem + fullchain.pem（服务启动时发现就自动开 7789 的 https）
# 说明：证书自签，手机第一次访问会提示「不安全」，点「继续访问」即可；
#       想让手机彻底不报警，把 fullchain.pem 传到手机，装成受信任证书（一次性）。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$dir  = Join-Path $root 'data\secrets\https'
if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

$cands = @('C:\Program Files\Git\usr\bin\openssl.exe', 'C:\Program Files\Git\mingw64\bin\openssl.exe')
$openssl = $null
foreach ($c in $cands) { if (Test-Path -LiteralPath $c) { $openssl = $c; break } }
if (-not $openssl) { $openssl = (Get-Command openssl -ErrorAction SilentlyContinue).Source }
if (-not $openssl) { throw '找不到 openssl.exe：请装 Git for Windows，或把 openssl 加进 PATH' }

$ips = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -ne '0.0.0.0' } | ForEach-Object { $_.IPAddress } | Sort-Object -Unique
$san = @('DNS:localhost')
foreach ($ip in $ips) { $san += 'IP:' + $ip }

# 域名不写死：优先读当前项目的 Cloudflare 区域配置，其次读隧道 host
$domain = $null
$zoneFile = Join-Path $root 'data\config\cf-zone.json'
if (Test-Path -LiteralPath $zoneFile) {
  try {
    $zone = Get-Content -LiteralPath $zoneFile -Encoding utf8 -Raw | ConvertFrom-Json
    if ($zone.name) { $domain = [string]$zone.name }
  } catch {}
}
if ($domain) {
  $san += @('DNS:' + $domain, 'DNS:ts.' + $domain)
}
$tunnelFile = Join-Path $root 'data\secrets\tunnel.json'
if (Test-Path -LiteralPath $tunnelFile) {
  try {
    $tunnel = Get-Content -LiteralPath $tunnelFile -Encoding utf8 -Raw | ConvertFrom-Json
    if ($tunnel.host) { $san += 'DNS:' + [string]$tunnel.host }
  } catch {}
}
$sanText = ($san | Sort-Object -Unique) -join ','

Push-Location $dir
try {
  # openssl 把进度打到 stderr，PS 5.1 会把它当报错；这里临时放行，成败以生成结果为准
  $ErrorActionPreference = 'Continue'
  & $openssl req -x509 -newkey rsa:2048 -sha256 -days 825 -nodes -keyout privkey.pem -out fullchain.pem -subj '/CN=115yingshiku' -addext ("subjectAltName=" + $sanText) 2>$null
} finally {
  Pop-Location
}

if (-not (Test-Path -LiteralPath (Join-Path $dir 'fullchain.pem'))) { throw '证书没有生成成功' }
Set-Content -LiteralPath (Join-Path $dir 'san.txt') -Value $sanText -Encoding utf8
Write-Output ('证书已生成：' + (Join-Path $dir 'fullchain.pem'))
Write-Output ('覆盖地址：' + $sanText)
Write-Output '下一步：重启服务（wscript tools\start-hidden.vbs），再访问 https://<本机IP>:7789'
