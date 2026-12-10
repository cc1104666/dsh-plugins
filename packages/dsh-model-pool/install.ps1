$ErrorActionPreference = 'Stop'
$profilePath = Join-Path $env:USERPROFILE '.dsh/profiles/desktop'
$destination = Join-Path $profilePath 'node_modules/dsh-model-pool'
New-Item -ItemType Directory -Force -Path $destination | Out-Null
foreach ($file in @('package.json','cordis.patch.yml','index.mjs','client.js','store.mjs','gateway.mjs','manager.html','providers.lock.json','THIRD_PARTY_NOTICES.md')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $destination $file) -Force
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'providers') -Destination $destination -Recurse -Force
$manifestFile = Join-Path $profilePath 'package.json'
$manifestText = Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8
$manifest = $manifestText | ConvertFrom-Json
$patchFile = Join-Path $profilePath 'cordis.patch.yml'
if (Test-Path -LiteralPath $patchFile) {
    $patchText = Get-Content -LiteralPath $patchFile -Raw -Encoding UTF8
    $nextPatch = $patchText.Replace('name: dsh-connect-workbuddy', 'name: dsh-model-pool/workbuddy').Replace('name: dsh-connect-trae', 'name: dsh-model-pool/trae')
    $nextPatch = [regex]::Replace($nextPatch, '(?m)^(\s*name:\s*)["'']?dsh-teleai["'']?\s*$', '${1}dsh-model-pool/teleai')
    if ($nextPatch -cne $patchText) {
        Copy-Item -LiteralPath $patchFile -Destination ($patchFile + '.pre-model-pool.' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.bak')
        if ((Get-Content -LiteralPath $patchFile -Raw -Encoding UTF8) -cne $patchText) { throw 'Profile patch changed concurrently' }
        [IO.File]::WriteAllText($patchFile + '.tmp', $nextPatch, [Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath ($patchFile + '.tmp') -Destination $patchFile -Force
    }
}
$embedded = @('dsh-connect-workbuddy','dsh-connect-trae','dsh-notrack','dsh-lightvela','dsh-teleai')
if ('dsh-model-pool' -notin $manifest.dsh.profile.bundles -or -not $manifest.dependencies.'dsh-model-pool' -or @($manifest.dsh.profile.bundles | Where-Object { $_ -in $embedded }).Count -gt 0 -or @($embedded | Where-Object { $manifest.dependencies.PSObject.Properties.Name -contains $_ }).Count -gt 0) {
    Copy-Item -LiteralPath $manifestFile -Destination ($manifestFile + '.pre-model-pool.' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.bak')
    if ('dsh-model-pool' -notin $manifest.dsh.profile.bundles) {
        $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles) + @('dsh-model-pool')
    }
    # 内置模块替代原 bundle，避免相同路由、服务和固定端口启动两次。保留原包与账号数据。
    $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles | Where-Object { $_ -notin $embedded })
    foreach ($name in $embedded) { $manifest.dependencies.PSObject.Properties.Remove($name) }
    $manifest.dependencies | Add-Member -NotePropertyName 'dsh-model-pool' -NotePropertyValue ('file:' + ($PSScriptRoot -replace '\\','/')) -Force
    if ((Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8) -cne $manifestText) { throw 'Profile changed concurrently' }
    [IO.File]::WriteAllText($manifestFile + '.tmp', ($manifest | ConvertTo-Json -Depth 100), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath ($manifestFile + '.tmp') -Destination $manifestFile -Force
}
Write-Output 'Installed standalone dsh-model-pool with five embedded providers. Restart DSH to activate. Original packages and account data are preserved; separate provider bundles are disabled.'
