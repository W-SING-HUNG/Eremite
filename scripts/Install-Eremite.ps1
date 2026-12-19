param(
    [Parameter(Mandatory)][string]$Package,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$Sha256,
    [Parameter(Mandatory)][string]$InstallParent,
    [Parameter(Mandatory)][ValidatePattern('^eremite-[a-zA-Z0-9-]{1,32}$')][string]$Name,
    [string]$ReviewRoot,
    [switch]$Account,
    [string]$ToolTempRoot = ([IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'Temp')),
    [ValidatePattern('^eremite-[a-zA-Z0-9-]{1,32}$')][string]$UpgradeFrom,
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedPreviousArtifact,
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedArtifact,
    [IO.FileStream]$InstallLease,
    [IO.FileStream]$PreviousLease,
    [switch]$Repair
)
. (Join-Path $PSScriptRoot 'windows-install-common.ps1')

$parent = Resolve-PlainDirectory $InstallParent
# New account installations start in an empty owned directory. The package
# hash, inventory and file hashes must all pass before publishing the scope.
$initialAccount = $Account -and !(Test-Path -LiteralPath (Join-Path $parent '.eremite-install-scope.json'))
if ($initialAccount) {
    if ($ReviewRoot -or $Repair -or $UpgradeFrom -or $PreviousLease -or $InstallLease -or
        @(Get-ChildItem -LiteralPath $parent -Force).Count) { throw 'Use an empty directory for a new account installation.' }
    $scope = [pscustomobject]@{kind='eremite-isolated-install-scope';mode='account';initialSlot=$Name;reviewId=[Guid]::NewGuid().ToString('D');root=$parent}
    $review = $parent
} else {
    $scope = Read-IsolatedMarker $parent '.eremite-install-scope.json' 'eremite-isolated-install-scope'
    if ($Account -and !(Test-AccountScope $scope)) { throw 'The selected directory belongs to a review.' }
    if (!$ReviewRoot -and (Test-AccountScope $scope)) { $ReviewRoot = $parent }
    if ((Test-AccountScope $scope) -and !$Repair -and !$UpgradeFrom -and $Name -ne $scope.initialSlot) {
        throw 'An existing account installation must be upgraded through its selected slot.'
    }
    $review = Resolve-PlainDirectory $ReviewRoot
    $reviewMarker = Resolve-InstallBinding $scope $review
    if ($scope.reviewId -ne $reviewMarker.reviewId -or $scope.root -ne $parent) { throw 'The service does not match the install scope.' }
}
$archiveDigest = $Sha256.ToLowerInvariant()
$target = Join-Path $parent $Name
if ($Repair) {
    if ($UpgradeFrom -or $ExpectedPreviousArtifact -or $InstallLease -or $PreviousLease) { throw 'Repair must use the selected slot and its own leases.' }
} else {
    $scratch = Resolve-PlainDirectory $ToolTempRoot
    if ($scratch.Length -gt 47) { throw 'The isolated tool temporary root exceeds the supported length.' }
}

function Copy-UpgradeState([string]$Source, [string]$Destination) {
    $resolved = Resolve-PlainDirectory $Source
    [void][IO.Directory]::CreateDirectory($Destination)
    foreach ($item in Get-ChildItem -LiteralPath $resolved -Force) {
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType -eq 'HardLink') { throw 'The old profile contains a linked entry.' }
        $next = Join-Path $Destination $item.Name
        if ($item.PSIsContainer) { Copy-UpgradeState $item.FullName $next }
        else {
            $inputStream = [IO.File]::OpenRead($item.FullName)
            try {
                $outputStream = [IO.FileStream]::new($next, [IO.FileMode]::CreateNew)
                try { $inputStream.CopyTo($outputStream); $outputStream.Flush($true) }
                finally { $outputStream.Dispose() }
            } finally { $inputStream.Dispose() }
            if ((Get-ProgramDigest $item.FullName) -ne (Get-ProgramDigest $next)) { throw 'The old profile changed during its copy.' }
        }
    }
}

$previous = $null
$previousRelease = $null
if ($UpgradeFrom) {
    if (!$ExpectedPreviousArtifact -or !$ExpectedArtifact -or $ExpectedPreviousArtifact -eq $ExpectedArtifact) { throw 'The upgrade requires distinct verified artifact identities.' }
    $previous = Resolve-PlainDirectory (Join-Path $parent $UpgradeFrom)
    $marker = Read-IsolatedMarker $previous '.eremite-installed.json' 'eremite-isolated-windows-install'
    if ($marker.root -ne $previous -or $marker.reviewRoot -ne $review -or $marker.artifactSha256 -ne $ExpectedPreviousArtifact) { throw 'The earlier slot has a different binding.' }
    $buildFile = Get-VerifiedInstalledProgram $previous $ExpectedPreviousArtifact 'app/.next-cloud/build-info.json'
    $build = Get-Content -LiteralPath $buildFile -Raw | ConvertFrom-Json
    if ($build.artifactSha256 -ne $ExpectedPreviousArtifact -or $build.sourceSha256 -notmatch '^[0-9a-f]{64}$') { throw 'The earlier release identity differs.' }
    $previousRelease = $build.sourceSha256
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = $null
$packageStream = $null
$repairMarker = $null
$installedInventory = $null
$retiredLauncher = $null
$ownedInstallLease = $null
$ownedPreviousLease = $null
$authorityLease = $null
$repairLease = $null
$stage = Join-Path $parent ('.installing-'+[Guid]::NewGuid().ToString('N'))
try {
    $installPath = Join-Path $parent 'update.lease'
    if ($InstallLease) { Confirm-IsolatedLease $InstallLease $installPath }
    else { $ownedInstallLease = Open-IsolatedLease $installPath }
    if ($Repair) {
        $target = Resolve-PlainDirectory $target
        $repairMarker = Read-IsolatedMarker $target '.eremite-installed.json' 'eremite-isolated-windows-install'
        if ($repairMarker.root -ne $target -or $repairMarker.reviewRoot -ne $review -or
            ($ExpectedArtifact -and $ExpectedArtifact -ne $repairMarker.artifactSha256)) { throw 'The repair slot has a different binding.' }
        $active = Read-IsolatedActiveRelease $parent $scope.reviewId
        if ($active) {
            if ($active.slot -ne $Name -or $active.artifactSha256 -ne $repairMarker.artifactSha256) {
                throw 'Only the selected installation can be repaired.'
            }
        } else {
            $initial = Get-IsolatedInitialSlot $parent $scope.reviewId
            if (($initial -and $initial -ne $Name) -or $repairMarker.PSObject.Properties['upgradeFromArtifact']) {
                throw 'Only a selected or initial installation can be repaired.'
            }
        }
        $authorityLease = Open-IsolatedLease (Join-Path $parent 'workspace.lease')
        $repairLease = Open-IsolatedLease (Join-Path $target 'runtime.lease')
        if (Test-Path -LiteralPath (Join-Path $target '.eremite-retired-launcher')) {
            if ((Get-LauncherProtocol $repairMarker) -ne 1 -or (Test-Path -LiteralPath (Join-Path $target 'app\Eremite.exe'))) {
                throw 'The legacy launcher transition is inconsistent.'
            }
            $retiredLauncher = Get-VerifiedInstalledProgram $target $repairMarker.artifactSha256 'app/Eremite.exe' -Retired
        }
        if ($repairMarker.PSObject.Properties['packageSha256'] -and $repairMarker.packageSha256 -cne $archiveDigest) {
            throw 'The repair archive does not match the installed package digest.'
        }
        $installedInventory = Read-InstalledProgramInventory $target $repairMarker.artifactSha256
    } elseif (Test-Path -LiteralPath $target) { throw 'The installation destination already exists.' }
    if ($previous) {
        $leaseFile = Join-Path $previous 'runtime.lease'
        if ($PreviousLease) { Confirm-IsolatedLease $PreviousLease $leaseFile }
        else { $ownedPreviousLease = Open-IsolatedLease $leaseFile }
    }
    $packageFile = Get-Item -LiteralPath $Package -Force
    if ($packageFile.PSIsContainer -or ($packageFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'The package is invalid.' }
    [void](Resolve-PlainDirectory $packageFile.DirectoryName)
    $packageStream = [IO.File]::OpenRead($packageFile.FullName)
    if ((Get-StreamDigest $packageStream) -cne $archiveDigest) { throw 'The package digest differs.' }
    $packageStream.Position = 0
    $zip = [IO.Compression.ZipArchive]::new($packageStream, [IO.Compression.ZipArchiveMode]::Read, $true)
    $manifest = $zip.GetEntry('manifest.json')
    if (-not $manifest -or $manifest.Length -gt 2000000 -or $zip.Entries.Count -gt 14000) { throw 'The package manifest is invalid.' }
    $reader = [IO.StreamReader]::new($manifest.Open())
    try { $inventory = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    if ($inventory.formatVersion -ne 1) { throw 'Unsupported package format.' }
    if ($initialAccount) {
        if ($inventory.serviceId -cnotmatch '^[a-f0-9]{64}$' -or $inventory.origin -cnotmatch '^https://[a-z0-9.-]+(:[0-9]{1,5})?$') {
            throw 'Invalid account package.'
        }
        $scope | Add-Member -NotePropertyName serviceId -NotePropertyValue $inventory.serviceId
        $scope | Add-Member -NotePropertyName origin -NotePropertyValue $inventory.origin
    }
    Assert-PackageBinding $scope $inventory
    if ($ExpectedArtifact -and $inventory.artifactSha256 -ne $ExpectedArtifact) { throw 'The package artifact does not match the verified release.' }
    $launchProtocol = Get-LauncherProtocol $inventory
    $inventoryJson = $inventory | ConvertTo-Json -Depth 8 -Compress
    if ($Repair -and ($launchProtocol -ne (Get-LauncherProtocol $repairMarker) -or
        $inventoryJson -cne ($installedInventory | ConvertTo-Json -Depth 8 -Compress))) {
        throw 'The repair archive inventory does not match the installed release.'
    }
    $expected = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
    [int64]$unpacked = 0
    foreach ($item in $inventory.files) {
        [void](Get-IsolatedProgramPath $stage $item.path)
        if ($item.sha256 -notmatch '^[0-9a-f]{64}$' -or $item.size -lt 0) { throw 'The manifest entry is invalid.' }
        $unpacked += [int64]$item.size
        if ($unpacked -gt 2GB) { throw 'The package exceeds the expanded size limit.' }
        $expected.Add($item.path,$item)
    }
    if ($zip.Entries.Count -ne $expected.Count+1 -or -not $expected.ContainsKey('app/Eremite.exe')) { throw 'The package is incomplete.' }
    [void](New-Item -Path $stage -ItemType Directory)
    $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach($member in $zip.Entries) {
        if($member.FullName -ceq 'manifest.json'){continue}
        if(-not $expected.ContainsKey($member.FullName) -or -not $seen.Add($member.FullName)) { throw 'Unexpected or duplicate package member.' }
        $entry=$expected[$member.FullName]
        if($member.Length -ne $entry.size){throw 'A package member changed size.'}
        $destination=Get-IsolatedProgramPath $stage $member.FullName
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
        $inputStream=$member.Open()
        try{
            $output=[IO.FileStream]::new($destination,[IO.FileMode]::CreateNew)
            try{$inputStream.CopyTo($output)}finally{$output.Dispose()}
        }finally{$inputStream.Dispose()}
        if((Get-ProgramDigest $destination) -ne $entry.sha256){throw 'A package member failed integrity verification.'}
    }
    if ($Repair) {
        $app = Join-Path $target 'app'
        $displaced = $null
        $displacedLauncher = $null
        $quarantine = Join-Path $parent ('.repair-displaced-' + [Guid]::NewGuid().ToString('N'))
        try {
            if ($retiredLauncher) {
                [IO.File]::Move($retiredLauncher, $quarantine + '.launcher')
                $displacedLauncher = $quarantine + '.launcher'
            }
            if (Test-Path -LiteralPath $app) {
                $app = Resolve-PlainDirectory $app
                [IO.Directory]::Move($app, $quarantine)
                $displaced = $quarantine
            }
            [IO.Directory]::Move((Join-Path $stage 'app'), $app)
        }
        catch {
            if ($displacedLauncher) { [IO.File]::Move($displacedLauncher, $retiredLauncher) }
            if ($displaced) { [IO.Directory]::Move($displaced, $app) }
            throw
        }
        # After abrupt interruption between the moves, the installation receipt still
        # binds a new repair to the same bytes. No replica path is moved or reopened.
        @{installed=$true;repaired=$true;root=$target;launcher=(Join-Path $app 'Eremite.exe');artifactSha256=$inventory.artifactSha256;
          launcherProtocol=$launchProtocol;displacedProgram=$displaced;registryChanged=$false}|ConvertTo-Json -Compress
        return
    }
    $inventoryJson | Set-Content -LiteralPath (Join-Path $stage '.eremite-package.json') -Encoding UTF8
    $installation = @{kind='eremite-isolated-windows-install';root=$target;reviewRoot=$review;toolTempRoot=$scratch;
        artifactSha256=$inventory.artifactSha256;packageSha256=$archiveDigest}
    $installation.launcherProtocol = $launchProtocol
    if ($previous) {
        foreach ($folder in @('device-profile', 'replica-fixtures', 'offline-file-fixtures', 'workspace-replicas', 'workspace-originals')) {
            $from = Join-Path $previous $folder
            if (Test-Path -LiteralPath $from) { Copy-UpgradeState $from (Join-Path $stage $folder) }
        }
        $installation.upgradeFromRelease = $previousRelease
        $installation.upgradeFromArtifact = $ExpectedPreviousArtifact
    }
    $installation|
      ConvertTo-Json -Compress|Set-Content -LiteralPath (Join-Path $stage '.eremite-installed.json') -Encoding UTF8
    if ($initialAccount) {
        if (Test-Path -LiteralPath (Join-Path $parent '.eremite-install-scope.json')) { throw 'Install scope already exists.' }
        Write-IsolatedMarker $parent '.eremite-install-scope.json' $scope
    }
    [IO.Directory]::Move($stage, $target)
    @{installed=$true;root=$target;launcher=(Join-Path $target 'app\Eremite.exe');artifactSha256=$inventory.artifactSha256;launcherProtocol=$launchProtocol;registryChanged=$false}|ConvertTo-Json -Compress
} finally {
    if ($repairLease) { $repairLease.Dispose() }
    if ($ownedPreviousLease) { $ownedPreviousLease.Dispose() }
    if ($authorityLease) { $authorityLease.Dispose() }
    if ($ownedInstallLease) { $ownedInstallLease.Dispose() }
    if ($zip) { $zip.Dispose() }
    if ($packageStream) { $packageStream.Dispose() }
    if(Test-Path -LiteralPath $stage){
        $owned=Resolve-PlainDirectory $stage
        if((Split-Path -Parent $owned) -eq $parent -and (Split-Path -Leaf $owned) -match '^\.installing-[0-9a-f]{32}$'){
            Remove-Item -LiteralPath $owned -Recurse -Force
        }
    }
}
