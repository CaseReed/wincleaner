param([Parameter(Mandatory = $true)][string]$Directory)
$ErrorActionPreference = 'Stop'
$version = (Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json).version
$names = @("WinCleaner_${version}_x64_en-US.msi", "WinCleaner_${version}_x64-setup.exe")
foreach ($name in $names) {
  $path = Join-Path $Directory $name
  $signature = Get-AuthenticodeSignature -LiteralPath $path
  if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) {
    throw "Installer does not have a valid trusted Authenticode signature: $name ($($signature.Status))"
  }
  Write-Output "Verified Authenticode signature: $name"
}
