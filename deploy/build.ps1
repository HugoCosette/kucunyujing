# Package builder (Windows PowerShell 5.1 compatible, ASCII only)
#   powershell -ExecutionPolicy Bypass -File deploy/build.ps1
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$outDir = Join-Path $PSScriptRoot 'out'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$pkg = Join-Path $outDir ("kucun-{0}.tar.gz" -f $stamp)

Push-Location $root
try {
  Write-Host '== 1/3 build web (server mode) ==' -ForegroundColor Cyan
  npm run build:server
  if ($LASTEXITCODE -ne 0) { throw 'web build failed' }

  Write-Host '== 2/3 install server production deps ==' -ForegroundColor Cyan
  npm --prefix server ci --omit=dev
  if ($LASTEXITCODE -ne 0) { throw 'server deps failed' }

  Write-Host '== 3/3 create tarball ==' -ForegroundColor Cyan
  tar -czf $pkg -C $root --exclude 'server/data' --exclude 'server/test' --exclude 'deploy/out' dist server deploy
  if ($LASTEXITCODE -ne 0) { throw 'tar failed' }
}
finally {
  Pop-Location
}

$leaf = Split-Path $pkg -Leaf
$size = [math]::Round((Get-Item $pkg).Length / 1MB, 1)
Write-Host ("DONE  {0}  ({1} MB)" -f $pkg, $size) -ForegroundColor Green
Write-Host ''
Write-Host 'Next:'
Write-Host ("  1) scp `"{0}`" root@8.166.117.48:/tmp/" -f $pkg)
Write-Host ("  2) scp deploy/install.sh root@8.166.117.48:/tmp/")
Write-Host ("  3) ssh root@8.166.117.48")
Write-Host ("     bash /tmp/install.sh /tmp/{0}" -f $leaf)

exit 0
