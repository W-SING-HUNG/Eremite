Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-ProgramDigest([string]$Filename) {
    $stream = [IO.File]::OpenRead($Filename)
    try { return Get-StreamDigest $stream }
    finally { $stream.Dispose() }
}

function Get-StreamDigest([IO.Stream]$Stream) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hash.ComputeHash($Stream)).Replace('-', '').ToLowerInvariant() }
    finally { $hash.Dispose() }
}

function Resolve-PlainDirectory([string]$Value) {
    if (-not [IO.Path]::IsPathRooted($Value) -or $Value.StartsWith('\\')) { throw 'A canonical local directory is required.' }
    $full = [IO.Path]::GetFullPath($Value).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $entry = Get-Item -LiteralPath $full -Force
    if (-not $entry.PSIsContainer -or $entry.FullName -ne $full) { throw 'Directory identity could not be resolved.' }
    for ($current = $entry; $current; $current = $current.Parent) {
        if ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse points are forbidden.' }
    }
    return $full
}

function Read-IsolatedMarker([string]$Root, [string]$Name, [string]$Kind) {
    $file = Join-Path $Root $Name
    $entry = Get-Item -LiteralPath $file -Force
    if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.Length -gt 8192) {
        throw 'The isolation marker is invalid.'
    }
    $result=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    if ($result.kind -ne $Kind) { throw 'The isolation marker is invalid.' }
    return $result
}

function Test-AccountScope($Scope) {
    return [bool]($Scope.PSObject.Properties['mode'] -and $Scope.mode -ceq 'account')
}

function Resolve-InstallBinding($Scope, [string]$Root) {
    if (Test-AccountScope $Scope) {
        if ($Scope.root -ne $Root -or $Scope.serviceId -cnotmatch '^[a-f0-9]{64}$' -or $Scope.reviewId -notmatch '^[0-9a-f-]{36}$') {
            throw 'The account installation is not bound to this service.'
        }
        return $Scope
    }
    return Read-IsolatedMarker $Root '.eremite-synthetic-review.json' 'eremite-cloud-synthetic-review'
}

function Assert-PackageBinding($Scope, $Inventory) {
    if (Test-AccountScope $Scope) {
        if ($Inventory.kind -cne 'eremite-windows-account-package' -or $Inventory.serviceId -cne $Scope.serviceId -or
            $Inventory.origin -cne $Scope.origin -or $Inventory.launcherProtocol -ne 2) {
            throw 'The package does not belong to the configured account service.'
        }
    } elseif ($Inventory.kind -cne 'eremite-windows-review-package') {
        throw 'Only a review package can be installed in a synthetic scope.'
    }
}

function Open-IsolatedLease([string]$Filename) {
    if (Test-Path -LiteralPath $Filename) {
        $entry = Get-Item -LiteralPath $Filename -Force
        if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.LinkType -eq 'HardLink') {
            throw 'The installation lease is invalid.'
        }
    }
    return [IO.FileStream]::new($Filename, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
}

function Confirm-IsolatedLease([IO.FileStream]$Lease, [string]$Filename) {
    if (!$Lease.CanWrite -or $Lease.Name -ne $Filename) { throw 'The borrowed installation lease is invalid.' }
}

function Write-IsolatedMarker([string]$Root, [string]$Name, $Value) {
    $target = Join-Path $Root $Name
    $temporary = Join-Path $Root ('.switch-' + [Guid]::NewGuid().ToString('N'))
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes(($Value | ConvertTo-Json -Compress))
    $stream = [IO.FileStream]::new($temporary, [IO.FileMode]::CreateNew)
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
    finally { $stream.Dispose() }
    if (Test-Path -LiteralPath $target) { [IO.File]::Replace($temporary, $target, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $target) }
}

function Read-IsolatedActiveRelease([string]$Parent, [string]$ReviewId) {
    if (!(Test-Path -LiteralPath (Join-Path $Parent 'active-release.json'))) { return }
    $active = Read-IsolatedMarker $Parent 'active-release.json' 'eremite-active-release'
    if ($active.reviewId -ne $ReviewId -or $active.slot -notmatch '^eremite-[a-zA-Z0-9-]{1,32}$' -or
        $active.artifactSha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'The selected release is invalid.' }
    return $active
}

function Get-IsolatedInitialSlot([string]$Parent, [string]$ReviewId) {
    if (!(Test-Path -LiteralPath (Join-Path $Parent '.eremite-update-policy.json'))) {
        $scope = Read-IsolatedMarker $Parent '.eremite-install-scope.json' 'eremite-isolated-install-scope'
        if ((Test-AccountScope $scope) -and $scope.reviewId -eq $ReviewId) { return $scope.initialSlot }
        return
    }
    $policy = Read-IsolatedMarker $Parent '.eremite-update-policy.json' 'eremite-update-policy'
    if ($policy.reviewId -ne $ReviewId -or $policy.initialSlot -notmatch '^eremite-[a-zA-Z0-9-]{1,32}$') {
        throw 'The initial release policy is invalid.'
    }
    return $policy.initialSlot
}

function Read-InstalledProgramInventory([string]$Root, [string]$Artifact) {
    $inventory = Get-Item -LiteralPath (Join-Path $Root '.eremite-package.json') -Force
    if ($inventory.PSIsContainer -or ($inventory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $inventory.LinkType -eq 'HardLink' -or $inventory.Length -gt 2097152) {
        throw 'The installed package receipt is invalid.'
    }
    $receipt = Get-Content -LiteralPath $inventory.FullName -Raw | ConvertFrom-Json
    $binding = Read-IsolatedMarker (Split-Path -Parent $Root) '.eremite-install-scope.json' 'eremite-isolated-install-scope'
    Assert-PackageBinding $binding $receipt
    if ($receipt.formatVersion -ne 1 -or
        $receipt.artifactSha256 -ne $Artifact -or $Artifact -cnotmatch '^[a-f0-9]{64}$') {
        throw 'The installed package receipt has a different identity.'
    }
    return $receipt
}

function Get-VerifiedInstalledProgram([string]$Root, [string]$Artifact, [string]$Relative, [switch]$Retired) {
    $receipt = Read-InstalledProgramInventory $Root $Artifact
    $records = @($receipt.files | Where-Object path -CEQ $Relative)
    $filename = if ($Retired) {
        if ($Relative -cne 'app/Eremite.exe') { throw 'Only the legacy launcher can be retained.' }
        Join-Path $Root '.eremite-retired-launcher'
    } else { Get-IsolatedProgramPath $Root $Relative }
    [void](Resolve-PlainDirectory (Split-Path -Parent $filename))
    $file = Get-Item -LiteralPath $filename -Force
    if ($records.Count -ne 1 -or
        $file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.LinkType -eq 'HardLink' -or
        (Get-ProgramDigest $file.FullName) -ne $records[0].sha256) { throw 'The installed program digest differs.' }
    return $file.FullName
}

function Get-LauncherProtocol($Marker) {
    if ($Marker.PSObject.Properties['launcherProtocol'] -and $Marker.launcherProtocol -eq 2) { return 2 }
    return 1
}

function Wait-IsolatedLaunchFence([string]$Filename) {
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        try { return Open-IsolatedLease $Filename }
        catch [IO.IOException] {
            if (($_.Exception.HResult -band 0xffff) -ne 32) { throw }
            if ($attempt -eq 29) { throw 'Another launch or update owns this installation.' }
            Start-Sleep -Milliseconds 200
        }
    }
}

function Get-IsolatedProgramPath([string]$Root,[string]$Relative) {
    if ($Relative -notmatch '^app/[A-Za-z0-9_@./\[\]().+ ~-]+$') { throw 'The package contains an invalid program path.' }
    foreach ($component in $Relative.Split('/')) {
        if ($component -match '(^\.{1,2}$|[ .]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$))') {
            throw 'The package contains a reserved program path.'
        }
    }
    $full = [IO.Path]::GetFullPath((Join-Path $Root $Relative.Replace('/', '\')))
    if (-not $full.StartsWith($Root+'\app\', [StringComparison]::OrdinalIgnoreCase)) { throw 'A program path escaped its root.' }
    return $full
}
