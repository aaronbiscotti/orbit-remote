$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\scripts\orbit-common.ps1')

$root = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
$userDir = Join-Path $root 'user'
$serviceDir = Join-Path $root 'service'
try {
    New-Item -ItemType Directory -Path $userDir -Force | Out-Null
    $userState = Join-Path $userDir 'sunshine_state.json'
    $serviceState = Join-Path $serviceDir 'sunshine_state.json'
    $original = '{"username":"owner","passwordSaltHex":"salt","passwordHashHex":"old","clients":[{"uuid":"revoked"}]}'
    [IO.File]::WriteAllText($userState, $original)
    Install-OrbitServiceConfig $userDir $serviceDir
    if ([IO.File]::ReadAllText($serviceState) -cne $original) { throw 'Initial handoff lost paired devices.' }

    $current = $original.Replace('revoked','new-device')
    [IO.File]::WriteAllText($serviceState, $current)
    Install-OrbitServiceConfig $userDir $serviceDir
    if ([IO.File]::ReadAllText($serviceState) -cne $current) { throw 'Re-applying the service rewrote its state.' }

    [IO.File]::WriteAllText($userState, $original.Replace('old','new'))
    Install-OrbitServiceConfig $userDir $serviceDir
    $saved = [IO.File]::ReadAllText($serviceState) | ConvertFrom-Json
    if ($saved.passwordHashHex -cne 'new' -or $saved.clients.Count -ne 1 -or $saved.clients[0].uuid -cne 'new-device') {
        throw 'Login repair must retain the current service pairing and leave the revoked device out.'
    }
    Write-Output 'PASS: service installation and login repair preserve the authoritative pairing list.'
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
