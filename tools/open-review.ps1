# Opens an LBA run for review in DIAdem (DRS-REQ-018). This is the station's entry for LBA; LBA runs:
#
#   powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File <station>\tools\open-review.ps1
#       -RunFolder <finished LBA run folder> -StationRoot <station root>
#
# It refuses a station root equal to or inside an LBA run folder before writing anything, refuses a DIAdem
# release that diadem-support.json does not list as supported 64-bit before contacting DIAdem (DRS-REQ-019), converts
# the run under the station root with the station's converter (DRS-REQ-014), and opens it through the live route
# (DIAdem.ToCommand, diadem/launch.vbs; DRS-REQ-015). The run folder is only read. An open DIAdem in this Windows
# session is used only while its Data Portal is empty; diadem/review.vbs never clears existing data. A DIAdem that
# the entry starts itself is shown, and its startup data, such as DIAdem's example data, is cleared before the review.
#
# On success it exits 0 and writes exactly one line to stdout, "DRS Review opened", after DIAdem reports the
# layout built. On failure it writes nothing to stdout and one line "<cause>. <fix hint>" to stderr, and exits:
#
# E4 (ADR-0009, decision 2): -CompareRunFolder <second finished LBA run folder> also converts that run under the same
# station root and opens it beside the first, aligned on an anchor both runs hold: the n-th DETT run-close event
# (-AnchorRunClose n, 1 by default) or a marker (-AnchorMarker <id or label>). A run without the anchor is refused with
# code 4 before DIAdem is contacted.
#
#   0  Opened.
#   1  Station installation or unexpected error: Node.js 24 or later not on PATH, a station file missing (such as
#      diadem/launch.vbs, diadem/review.vbs or tools/diadem-registration.ps1), an invalid diadem-support.json.
#   2  Bad arguments, including a run folder that is not on a local drive (UNC or device path).
#   3  Station root refused: equal to or inside an LBA run folder or a NITraces folder, or not a folder. Nothing was written.
#   4  Failed conversion: the run folder is not a convertible finished LBA run, or (E4) a run lacks the anchor.
#      DIAdem was not contacted.
#   5  No supported 64-bit DIAdem: none registered, or a release diadem-support.json does not list for 64-bit.
#   6  DIAdem automation not registered: unreadable registration metadata, no DIAdem.ToCommand class, or a
#      32-bit PowerShell host.
#   7  DIAdem session not usable: a DRS Review sheet already open, Data Portal not empty, DIAdem busy, more than
#      one DIAdem or one in another Windows session, another DRS launch in progress or one that stopped
#      unexpectedly.
#   8  DIAdem did not confirm the layout: DIAdem refused or failed the review command, or did not report it opened.
#
# The same codes, with code 4 for a refused snapshot, are shared through tools/drs-entry.ps1. The table is also
# under DRS-REQ-018 in docs/requirements/srs.md.
#
# Developer route (T-015): -Tdms <trusted local run.tdms made by drs-convert> [-UseOpenDIAdem] opens an already
# converted file. Without -UseOpenDIAdem it refuses an open DIAdem (code 7). It prints the same one success line.

$arguments = $args
try {
    . (Join-Path $PSScriptRoot 'drs-entry.ps1')
} catch {
    [Console]::Error.WriteLine('The station is incomplete: tools/drs-entry.ps1 did not load. Reinstall the pinned station release.')
    exit 1
}

Invoke-DrsEntry -Success 'DRS Review opened' -Body {
    $usage = 'Use: open-review.ps1 -RunFolder <finished LBA run folder> -StationRoot <station root> [-CompareRunFolder <second run folder> [-AnchorRunClose <n> | -AnchorMarker <id or label>]].'
    $options = Read-DrsArguments $arguments @{
        RunFolder = 'Value'; StationRoot = 'Value'; Tdms = 'Value'; UseOpenDIAdem = 'Switch'
        CompareRunFolder = 'Value'; AnchorRunClose = 'Value'; AnchorMarker = 'Value'
    } $usage
    $developer = $options.ContainsKey('Tdms') -or $options.ContainsKey('UseOpenDIAdem')
    $comparing = $options.ContainsKey('CompareRunFolder')
    if ($developer -and ($options.ContainsKey('RunFolder') -or $options.ContainsKey('StationRoot') -or $comparing)) {
        Stop-DrsEntry $DrsExit.Arguments "-Tdms and -UseOpenDIAdem cannot be combined with -RunFolder, -StationRoot or -CompareRunFolder. $usage"
    }
    if (-not $comparing -and ($options.ContainsKey('AnchorRunClose') -or $options.ContainsKey('AnchorMarker'))) {
        Stop-DrsEntry $DrsExit.Arguments "-AnchorRunClose and -AnchorMarker choose the anchor of -CompareRunFolder. $usage"
    }
    if ($developer) {
        $tdms = [string] $options['Tdms']
        if ([string]::IsNullOrWhiteSpace($tdms)) {
            Stop-DrsEntry $DrsExit.Arguments 'Supply -Tdms with a trusted local run.tdms produced by drs-convert. No data was generated and DIAdem was not contacted.'
        }
        $file = Get-Item -LiteralPath $tdms -ErrorAction SilentlyContinue
        if ($null -eq $file -or $file.PSIsContainer -or $file.Name -ne 'run.tdms' -or $file.FullName -notmatch '^[A-Za-z]:\\') {
            Stop-DrsEntry $DrsExit.Arguments 'Select a trusted local station run.tdms, not the original LBA capture. DIAdem was not contacted.'
        }
        $null = Get-DrsLaunchScript
        Assert-Drs64BitHost
        $null = Invoke-DrsNode @{ action = 'detect' }
        Invoke-DrsLiveReview -Tdms $file.FullName -AllowOpenDIAdem ([bool] $options['UseOpenDIAdem'])
        return
    }
    $runFolder = [string] $options['RunFolder']
    $stationRoot = [string] $options['StationRoot']
    if ([string]::IsNullOrWhiteSpace($runFolder) -or [string]::IsNullOrWhiteSpace($stationRoot)) {
        Stop-DrsEntry $DrsExit.Arguments "Supply -RunFolder and -StationRoot. $usage Nothing was written and DIAdem was not contacted."
    }
    # An incomplete station is refused before the run is converted.
    $null = Get-DrsLaunchScript
    Assert-Drs64BitHost
    if ($comparing) {
        $request = @{ action = 'compare'; runFolder = $runFolder; stationRoot = $stationRoot; compareRunFolder = [string] $options['CompareRunFolder'] }
        if ($options.ContainsKey('AnchorRunClose')) { $request.anchorRunClose = [string] $options['AnchorRunClose'] }
        if ($options.ContainsKey('AnchorMarker')) { $request.anchorMarker = [string] $options['AnchorMarker'] }
        $converted = Invoke-DrsNode $request
        $compare = @{
            Tdms = [string] $converted.compareTdms; Anchor = [string] $converted.anchor
            AnchorA = [double]::Parse([string] $converted.anchorA, [Globalization.CultureInfo]::InvariantCulture)
            AnchorB = [double]::Parse([string] $converted.anchorB, [Globalization.CultureInfo]::InvariantCulture)
        }
        Invoke-DrsLiveReview -Tdms ([string] $converted.tdms) -AllowOpenDIAdem $true -Compare $compare
        return
    }
    $converted = Invoke-DrsNode @{ action = 'review'; runFolder = $runFolder; stationRoot = $stationRoot }
    Invoke-DrsLiveReview -Tdms ([string] $converted.tdms) -AllowOpenDIAdem $true
}
