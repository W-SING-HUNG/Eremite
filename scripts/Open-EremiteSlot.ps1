param([Parameter(Mandatory)][string]$InstallParent, [switch]$VerifyOnly, [switch]$ApplyAvailableUpdate)
. (Join-Path $PSScriptRoot 'windows-install-common.ps1')

$parent = Resolve-PlainDirectory $InstallParent
$scope = Read-IsolatedMarker $parent '.eremite-install-scope.json' 'eremite-isolated-install-scope'
$policy = $null
$deferred = $false
if ($ApplyAvailableUpdate) {
    $policy = Read-IsolatedMarker $parent '.eremite-update-policy.json' 'eremite-update-policy'
    if ($policy.reviewId -ne $scope.reviewId) { throw 'The update policy is outside the install scope.' }
    $delivery = @{}
    foreach ($name in @('ReleaseDirectory','FeedUri','LoopbackTestCa')) {
        if ($policy.PSObject.Properties[$name] -and $policy.$name) { $delivery[$name] = $policy.$name }
    }
    try {
        & (Join-Path $PSScriptRoot 'Update-Eremite.ps1') -InstallParent $parent -ReviewRoot $policy.reviewRoot `
            -ToolTempRoot $policy.toolTempRoot @delivery -TrustedKeyFile $policy.trustedKeyFile `
            -TrustedKeySha256 $policy.trustedKeySha256 -InitialSlot $policy.initialSlot -InitialSequence $policy.initialSequence -AllowCurrent | Out-Null
    } catch {
        $deferred = $true
    }
}

$fence = Wait-IsolatedLaunchFence (Join-Path $parent 'update.lease')
try {
    $initialFallback = !(Test-Path -LiteralPath (Join-Path $parent 'active-release.json'))
    if ($initialFallback -and !$policy -and (Test-AccountScope $scope)) {
        $policy = [pscustomobject]@{initialSlot=$scope.initialSlot; initialSequence=0; reviewRoot=$parent}
    }
    $active = if ($initialFallback) {
        if (!$policy -or $policy.initialSlot -notmatch '^eremite-[a-zA-Z0-9-]{1,32}$' -or
            "$($policy.initialSequence)" -notmatch '^\d{1,9}$') { throw 'An initial update policy is required.' }
        $review = Resolve-PlainDirectory $policy.reviewRoot
        $fixture = Resolve-InstallBinding $scope $review
        if ($fixture.reviewId -ne $scope.reviewId) { throw 'The initial slot is outside the install scope.' }
        [pscustomobject]@{kind='eremite-active-release';reviewId=$scope.reviewId;slot=$policy.initialSlot;sequence=[int]$policy.initialSequence}
    } else { Read-IsolatedMarker $parent 'active-release.json' 'eremite-active-release' }
    if ($scope.root -ne $parent -or $scope.reviewId -ne $active.reviewId -or $active.slot -notmatch '^eremite-[a-zA-Z0-9-]{1,32}$') { throw 'The selected release is invalid.' }
    $slot = Resolve-PlainDirectory (Join-Path $parent $active.slot)
    $marker = Read-IsolatedMarker $slot '.eremite-installed.json' 'eremite-isolated-windows-install'
    if ($marker.root -ne $slot -or $marker.artifactSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        ($initialFallback -and $marker.reviewRoot -ne $review) -or
        (!$initialFallback -and $marker.artifactSha256 -ne $active.artifactSha256)) { throw 'The selected installation differs from the active release.' }
    if ($initialFallback) { $active | Add-Member -NotePropertyName 'artifactSha256' -NotePropertyValue $marker.artifactSha256 }

    $app = Resolve-PlainDirectory (Join-Path $slot 'app')
    $protocol = Get-LauncherProtocol $marker
    $runtimePath = Join-Path $slot 'runtime.lease'
    if ($protocol -eq 1 -and (Test-Path -LiteralPath (Join-Path $slot '.eremite-retired-launcher'))) {
        if (Test-Path -LiteralPath (Join-Path $app 'Eremite.exe')) { throw 'The selected legacy launcher has a duplicate.' }
        $runtime = Open-IsolatedLease $runtimePath
        try {
            $retained = Get-VerifiedInstalledProgram $slot $marker.artifactSha256 'app/Eremite.exe' -Retired
            [IO.File]::Move($retained, (Join-Path $app 'Eremite.exe'))
        } finally { $runtime.Dispose() }
    }
    $launcher = Get-VerifiedInstalledProgram $slot $marker.artifactSha256 'app/Eremite.exe'
    if ($VerifyOnly) {
        if ($deferred) { $active | Add-Member -NotePropertyName 'updateDeferred' -NotePropertyValue $true }
        $active | ConvertTo-Json -Compress
        return
    }
    if ($deferred) { Write-Warning 'The update was deferred. Opening the verified current slot.' }
    if ($protocol -eq 1) {
        # The legacy executable obtains its own runtime lease asynchronously.
        # Keep the installation fenced until it is running or has exited.
        try { $runtime = Open-IsolatedLease $runtimePath }
        catch [IO.IOException] {
            if (($_.Exception.HResult -band 0xffff) -ne 32) { throw }
            Write-Output 'Eremite is already running.'
            return
        }
        $runtime.Dispose()
        $process = Start-Process -FilePath $launcher -WorkingDirectory $app -WindowStyle Hidden -PassThru
        try {
            for ($attempt=0; $attempt -lt 50 -and !$process.HasExited; $attempt++) {
                try { $runtime = Open-IsolatedLease $runtimePath }
                catch [IO.IOException] {
                    if (($_.Exception.HResult -band 0xffff) -ne 32) { throw }
                    return
                }
                $runtime.Dispose()
                Start-Sleep -Milliseconds 100
            }
        } finally { $process.Dispose() }
        return
    }
} finally { $fence.Dispose() }

# Protocol 2 takes its own install-root fence and rereads the active pointer
# under the lock immediately before acquiring authority to the replica.
Start-Process -FilePath $launcher -WorkingDirectory $app -WindowStyle Hidden
