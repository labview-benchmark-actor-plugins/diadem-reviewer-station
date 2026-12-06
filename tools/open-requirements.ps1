# Opens an ecosystem requirements snapshot in DIAdem (DRS-REQ-022).
#
#   powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File <station>\tools\open-requirements.ps1
#       -Snapshot <local snapshot file> -StationRoot <station root>
#
# It refuses a station root equal to or inside an LBA run folder before writing anything, refuses an unsupported
# DIAdem release before contacting DIAdem, converts the snapshot under the station root, and opens it through the
# live route (DIAdem.ToCommand, diadem/launch.vbs). The snapshot is only read. An open DIAdem in this Windows
# session is used only while its Data Portal is empty; a DIAdem that the entry starts itself is shown, and its
# startup data is cleared before the review.
#
# On success it exits 0 and writes exactly one line to stdout, "DRS Requirements opened", after DIAdem reports the
# layout built. On failure it writes nothing to stdout and one line "<cause>. <fix hint>" to stderr, with the
# exit codes documented under DRS-REQ-018 in docs/requirements/srs.md. Code 4 denotes a refused snapshot.

$arguments = $args
try {
    . (Join-Path $PSScriptRoot 'drs-entry.ps1')
} catch {
    [Console]::Error.WriteLine('The station is incomplete: tools/drs-entry.ps1 did not load. Reinstall the pinned station release.')
    exit 1
}

Invoke-DrsEntry -Success 'DRS Requirements opened' -Body {
    $usage = 'Use: open-requirements.ps1 -Snapshot <local snapshot file> -StationRoot <station root>.'
    $options = Read-DrsArguments $arguments @{ Snapshot = 'Value'; StationRoot = 'Value' } $usage
    $snapshot = [string] $options['Snapshot']
    $stationRoot = [string] $options['StationRoot']
    if ([string]::IsNullOrWhiteSpace($snapshot) -or [string]::IsNullOrWhiteSpace($stationRoot)) {
        Stop-DrsEntry $DrsExit.Arguments "Supply -Snapshot and -StationRoot. $usage Nothing was written and DIAdem was not contacted."
    }
    $null = Get-DrsLaunchScript 'requirements'
    Assert-Drs64BitHost
    $converted = Invoke-DrsNode @{ action = 'requirements'; snapshotPath = $snapshot; stationRoot = $stationRoot }
    Invoke-DrsLiveReview -Tdms ([string] $converted.tdms) -AllowOpenDIAdem $true -Layout 'requirements'
}
