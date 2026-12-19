param([Parameter(Mandatory)][string]$InstallRoot)
. (Join-Path $PSScriptRoot 'windows-install-common.ps1')
$root = Resolve-PlainDirectory $InstallRoot
$parent = Resolve-PlainDirectory (Split-Path -Parent $root)
$scope = Read-IsolatedMarker $parent '.eremite-install-scope.json' 'eremite-isolated-install-scope'
$name = Split-Path -Leaf $root
if ($scope.root -ne $parent -or $name -notmatch '^eremite-[a-zA-Z0-9-]{1,32}$') {
    throw 'The installation is not owned by the isolated installer.'
}
$updateLease = Open-IsolatedLease (Join-Path $parent 'update.lease')
$authorityLease = $null
$runtimeLease = $null
try {
    $install = Read-IsolatedMarker $root '.eremite-installed.json' 'eremite-isolated-windows-install'
    $review = Resolve-PlainDirectory $install.reviewRoot
    $fixture = Resolve-InstallBinding $scope $review
    if ($install.root -ne $root -or $scope.reviewId -ne $fixture.reviewId) { throw 'The installation has a different binding.' }
    $active = Read-IsolatedActiveRelease $parent $scope.reviewId
    $authorityLease = Open-IsolatedLease (Join-Path $parent 'workspace.lease')
    $runtimeLease = Open-IsolatedLease (Join-Path $root 'runtime.lease')
    if ($active -and $active.slot -eq $name) {
        throw 'The active installation cannot be uninstalled. Use Install-Eremite.ps1 -Repair to restore its program.'
    }
    if (!$active) {
        $initial = Get-IsolatedInitialSlot $parent $scope.reviewId
        $offlineState = @('device-profile', 'replica-fixtures', 'offline-file-fixtures', 'workspace-replicas', 'workspace-originals', '.eremite-retired-launcher') |
            Where-Object { Test-Path -LiteralPath (Join-Path $root $_) }
        if ($initial -eq $name -or ($offlineState -and !$install.PSObject.Properties['upgradeFromArtifact'])) {
            throw 'An initial installation with offline authority cannot be uninstalled. Use Install-Eremite.ps1 -Repair to restore its program.'
        }
    }
    $app = Resolve-PlainDirectory (Join-Path $root 'app')
    $inventory = Read-InstalledProgramInventory $root $install.artifactSha256
    $expected=[Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach($entry in $inventory.files) { $expected.Add((Get-IsolatedProgramPath $root $entry.path),$entry.sha256) }
    $pending=[Collections.Generic.Stack[string]]::new()
    $pending.Push($app)
    $seen=0
    while($pending.Count){
        foreach($entry in Get-ChildItem -LiteralPath $pending.Pop() -Force) {
            if(($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.LinkType -eq 'HardLink'){throw 'An installed file became a link.'}
            if($entry.PSIsContainer){$pending.Push($entry.FullName);continue}
            if(-not $expected.ContainsKey($entry.FullName) -or (Get-ProgramDigest $entry.FullName) -ne $expected[$entry.FullName]) {
                throw 'An unknown or modified program file prevents uninstall.'
            }
            $seen++
        }
    }
    if (Test-Path -LiteralPath (Join-Path $root '.eremite-retired-launcher')) {
        if (Test-Path -LiteralPath (Join-Path $app 'Eremite.exe')) { throw 'The legacy launcher has a duplicate.' }
        [void](Get-VerifiedInstalledProgram $root $install.artifactSha256 'app/Eremite.exe' -Retired)
        $seen++
    }
    if($seen -ne $expected.Count){throw 'The installed program tree is incomplete.'}
    if((Resolve-PlainDirectory $app) -ne (Join-Path $root 'app')) { throw 'The uninstall target moved.' }
    Remove-Item -LiteralPath $app -Recurse -Force
    @{uninstalled=$true;root=$root;profileRetained=$true;registryChanged=$false}|ConvertTo-Json -Compress
} finally {
    if ($runtimeLease) { $runtimeLease.Dispose() }
    if ($authorityLease) { $authorityLease.Dispose() }
    $updateLease.Dispose()
}
