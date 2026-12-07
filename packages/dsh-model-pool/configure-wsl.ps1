param([string]$Gateway)
$ErrorActionPreference = 'Stop'
$adapters = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -like '*WSL*' -and $_.IPAddress -notlike '169.254.*' })
if ($Gateway) { $adapters = @($adapters | Where-Object IPAddress -eq $Gateway) }
if ($adapters.Count -ne 1) { throw 'Specify -Gateway with the IPv4 address of the Windows WSL adapter.' }
$adapter = $adapters[0]
$Gateway = $adapter.IPAddress
$bytes = [Net.IPAddress]::Parse($Gateway).GetAddressBytes()
for ($index = 0; $index -lt 4; $index++) {
    $bits = [Math]::Max(0, [Math]::Min(8, $adapter.PrefixLength - $index * 8))
    $mask = if ($bits -eq 0) { 0 } else { 256 - [Math]::Pow(2, 8 - $bits) }
    $bytes[$index] = $bytes[$index] -band [int]$mask
}
$subnet = ($bytes -join '.') + '/' + $adapter.PrefixLength
& netsh interface portproxy add v4tov4 listenaddress=$Gateway listenport=44110 connectaddress=127.0.0.1 connectport=44110
if ($LASTEXITCODE -ne 0) { throw 'Portproxy configuration failed' }
if (Get-NetFirewallRule -Name 'DSH-WSL-Model-Pool' -ErrorAction SilentlyContinue) {
    Set-NetFirewallRule -Name 'DSH-WSL-Model-Pool' -LocalAddress $Gateway -RemoteAddress $subnet | Out-Null
} else {
    New-NetFirewallRule -Name 'DSH-WSL-Model-Pool' -DisplayName 'DSH unified model pool from WSL only' -Direction Inbound -Action Allow -Protocol TCP -LocalAddress $Gateway -LocalPort 44110 -RemoteAddress $subnet -Profile Any | Out-Null
}
Write-Output "WSL Base URL: http://${Gateway}:44110/v1"
