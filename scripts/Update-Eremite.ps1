param(
    [Parameter(Mandatory)][string]$InstallParent,
    [string]$ReviewRoot,
    [Parameter(Mandatory)][string]$ToolTempRoot,
    [string]$ReleaseDirectory,
    [string]$FeedUri,
    [string]$LoopbackTestCa,
    [Parameter(Mandatory)][string]$TrustedKeyFile,
    [Parameter(Mandatory)][string]$TrustedKeySha256,
    [ValidatePattern('^eremite-[a-zA-Z0-9-]{1,32}$')][string]$InitialSlot,
    [ValidateRange(0,999999999)][int]$InitialSequence = 0,
    [switch]$AllowCurrent,
    [switch]$RetryFailedBoot
)
. (Join-Path $PSScriptRoot 'windows-install-common.ps1')

$parent = Resolve-PlainDirectory $InstallParent
if ([bool]$ReleaseDirectory -eq [bool]$FeedUri) { throw 'Supply one local release directory or HTTPS feed.' }
$releasePath = if ($ReleaseDirectory) { Resolve-PlainDirectory $ReleaseDirectory } else { $null }
if ($TrustedKeySha256 -notmatch '^[0-9a-fA-F]{64}$' -or (Get-ProgramDigest $TrustedKeyFile) -ne $TrustedKeySha256) { throw 'The trusted signing key differs.' }
$scope = Read-IsolatedMarker $parent '.eremite-install-scope.json' 'eremite-isolated-install-scope'
if (!$ReviewRoot -and (Test-AccountScope $scope)) { $ReviewRoot = $parent }
$review = Resolve-PlainDirectory $ReviewRoot
$fixture = Resolve-InstallBinding $scope $review
if ($scope.root -ne $parent -or $scope.reviewId -ne $fixture.reviewId) { throw 'The update is outside the install scope.' }
$pointer = Join-Path $parent 'active-release.json'
$lease = Open-IsolatedLease (Join-Path $parent 'update.lease')
$previousLease = $null
$authorityLease = $null
$remoteStage = $null
try {
    $hasPointer = Test-Path -LiteralPath $pointer
    if ($hasPointer) {
        $active = Read-IsolatedMarker $parent 'active-release.json' 'eremite-active-release'
    } else {
        if (!$InitialSlot) { throw 'Provide the currently installed slot on first use.' }
        $active = @{slot=$InitialSlot;sequence=$InitialSequence;reviewId=$fixture.reviewId}
    }
    if ($active.slot -notmatch '^eremite-[a-zA-Z0-9-]{1,32}$' -or $active.reviewId -ne $fixture.reviewId -or
        [int64]$active.sequence -lt 0 -or [int64]$active.sequence -gt 999999999) { throw 'The selected release is invalid.' }
    $previous = Resolve-PlainDirectory (Join-Path $parent $active.slot)
    $marker = Read-IsolatedMarker $previous '.eremite-installed.json' 'eremite-isolated-windows-install'
    if ($marker.root -ne $previous -or $marker.reviewRoot -ne $review -or ($hasPointer -and $marker.artifactSha256 -ne $active.artifactSha256)) { throw 'The selected release changed.' }
    $node = Get-VerifiedInstalledProgram $previous $marker.artifactSha256 'app/runtime/node.exe'
    $recentFailure = $null
    $rejection = 'startup-rejected-release.json'
    if (!$RetryFailedBoot -and (Test-Path -LiteralPath (Join-Path $parent $rejection))) {
        $failure = Read-IsolatedMarker $parent $rejection 'eremite-rejected-release-boot'
        if ($failure.reviewId -eq $fixture.reviewId -and $failure.predecessorArtifact -eq $marker.artifactSha256 -and
            $failure.artifactSha256 -cmatch '^[a-f0-9]{64}$' -and [int64]$failure.retryAfter -gt [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) {
            $recentFailure = $failure.artifactSha256
        }
    }
    if ($FeedUri) {
        $remoteStage = Join-Path $parent ('.update-' + [Guid]::NewGuid().ToString('N'))
        if (Test-Path -LiteralPath $remoteStage) { throw 'The update staging directory already exists.' }
        [void][IO.Directory]::CreateDirectory($remoteStage)
        $allow = ($AllowCurrent -and $hasPointer).ToString().ToLowerInvariant()
        $caArgument = if ($LoopbackTestCa) { $LoopbackTestCa } else { '-' }
        $failedArgument = if ($recentFailure) { $recentFailure } else { '-' }
        $fetchOptions = @($FeedUri, $remoteStage, $TrustedKeyFile, $TrustedKeySha256, [string]$active.sequence, $marker.artifactSha256, $allow, $caArgument, $failedArgument)
        $download = & $node (Join-Path $PSScriptRoot 'fetch-windows-release.mjs') @fetchOptions
        if ($LASTEXITCODE -ne 0) { throw 'The HTTPS update could not be prepared.' }
        if (($download | ConvertFrom-Json).PSObject.Properties.Name -contains 'current') { $active | ConvertTo-Json -Compress; return }
        $releasePath = $remoteStage
    }
    $manifest = Join-Path $releasePath 'release.json'
    $signature = Join-Path $releasePath 'release.sig'
    $archive = Join-Path $releasePath 'Eremite-Windows-x64-Review.zip'
    $verified = & $node (Join-Path $PSScriptRoot 'verify-windows-release.mjs') $manifest $signature $TrustedKeyFile $archive $TrustedKeySha256
    if ($LASTEXITCODE -ne 0) { throw 'The signed update failed verification.' }
    $release = $verified | ConvertFrom-Json
    if ($AllowCurrent -and $hasPointer -and $release.sequence -eq [int64]$active.sequence -and $release.artifactSha256 -eq $active.artifactSha256) {
        $active | ConvertTo-Json -Compress
        return
    }
    if ($release.sequence -le [int64]$active.sequence -or $release.predecessorArtifact -ne $marker.artifactSha256) { throw 'The release is outdated or belongs to a different predecessor.' }
    if ($release.artifactSha256 -eq $recentFailure) { throw 'This release recently failed to start and its retry is deferred.' }
    $name = 'eremite-release-' + $release.sequence
    if (Test-Path -LiteralPath (Join-Path $parent $name)) {
        # A stopped update can leave an installed slot before pointer publication.
        # Stage from the current active slot again so newer local edits are retained.
        $name += '-' + [Guid]::NewGuid().ToString('N').Substring(0,8)
    }
    # Older launchers use the per-slot lease, so hold both locks until activation.
    $authorityLease = Open-IsolatedLease (Join-Path $parent 'workspace.lease')
    $previousLease = Open-IsolatedLease (Join-Path $previous 'runtime.lease')
    $installed = & (Join-Path $PSScriptRoot 'Install-Eremite.ps1') -Package $archive -Sha256 $release.archiveSha256 -InstallParent $parent `
        -Name $name -ReviewRoot $review -ToolTempRoot $ToolTempRoot -UpgradeFrom $active.slot `
        -ExpectedPreviousArtifact $marker.artifactSha256 -ExpectedArtifact $release.artifactSha256 -InstallLease $lease -PreviousLease $previousLease | ConvertFrom-Json
    if (!$installed.installed -or $installed.artifactSha256 -ne $release.artifactSha256 -or $installed.launcherProtocol -ne 2) {
        throw 'Installation did not return a verified slot with startup protection.'
    }
    $candidate = Resolve-PlainDirectory (Join-Path $parent $name)
    $launcher = Get-VerifiedInstalledProgram $candidate $release.artifactSha256 'app/Eremite.exe'
    $probe = $null
    $healthy = $false
    $bootStatus = 'probe_launch_failed'
    try {
        $probe = Start-Process -FilePath $launcher -ArgumentList '--startup-probe' -WorkingDirectory (Split-Path -Parent $launcher) -WindowStyle Hidden -PassThru
        $ready = $probe.WaitForExit(90000)
        $bootStatus = if ($ready) { 'probe_host_failed' } else { 'probe_timeout' }
        if (!$ready) { $probe.Kill(); [void]$probe.WaitForExit(5000) }
        $healthy = $ready -and $probe.ExitCode -eq 0
    } catch {
        $healthy = $false
    } finally { if ($probe) { $probe.Dispose() } }
    if (!$healthy) {
        Write-IsolatedMarker $parent $rejection @{kind='eremite-rejected-release-boot';reviewId=$fixture.reviewId;
            predecessorArtifact=$marker.artifactSha256;artifactSha256=$release.artifactSha256;slot=$name;
                reason=$bootStatus;retryAfter=[DateTimeOffset]::UtcNow.AddMinutes(20).ToUnixTimeMilliseconds()}
        throw 'The candidate could not start. The previous verified slot remains selected.'
    }
    if ($release.expiresAt -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'The verified release expired before activation.' }
    $next = @{kind='eremite-active-release';reviewId=$fixture.reviewId;slot=$name;sequence=$release.sequence;version=$release.version;
        artifactSha256=$release.artifactSha256;previousSlot=$active.slot;previousArtifactSha256=$marker.artifactSha256}
    # Protocol 1 never consulted the active pointer. Retain its exact launcher
    # outside app/ so direct launches cannot reopen a stale encrypted replica.
    # If interrupted here, the launcher can restore it while the old slot is
    # still selected and both the installation and legacy runtime are fenced.
    if ((Get-LauncherProtocol $marker) -eq 1) {
        $retired = Join-Path $previous '.eremite-retired-launcher'
        if (Test-Path -LiteralPath $retired) {
            [void](Get-VerifiedInstalledProgram $previous $marker.artifactSha256 'app/Eremite.exe' -Retired)
            if (Test-Path -LiteralPath (Join-Path $previous 'app/Eremite.exe')) { throw 'The legacy launcher retirement is inconsistent.' }
        } else {
            $earlierLauncher = Get-VerifiedInstalledProgram $previous $marker.artifactSha256 'app/Eremite.exe'
            [IO.File]::Move($earlierLauncher, $retired)
        }
    }
    Write-IsolatedMarker $parent 'active-release.json' $next
    $next | ConvertTo-Json -Compress
} finally {
    if ($previousLease) { $previousLease.Dispose() }
    if ($authorityLease) { $authorityLease.Dispose() }
    $lease.Dispose()
    if ($remoteStage -and (Test-Path -LiteralPath $remoteStage)) {
        $staged = Resolve-PlainDirectory $remoteStage
        if ((Split-Path -Parent $staged) -eq $parent -and (Split-Path -Leaf $staged) -match '^\.update-[0-9a-f]{32}$') {
            foreach ($name in @('release.json','release.sig','Eremite-Windows-x64-Review.zip')) {
                $file = Join-Path $staged $name
                if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file }
            }
            [IO.Directory]::Delete($staged)
        }
    }
}
