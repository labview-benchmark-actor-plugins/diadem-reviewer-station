# Drafts findings from an already-converted LBA run (DRS-REQ-027). The required station root is checked with the
# converter's safety guard. This command only reads the source run and <StationRoot>\run-<uuid>\ artifacts; it never
# reconverts, writes, contacts GitHub or detects/contacts DIAdem.
#
#   powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File <station>\tools\draft-findings.ps1
#       -RunFolder <finished LBA run folder> -StationRoot <station root> [-ExpectUtcOffset <+hh:mm>]
#
# Success is exit 0 and one ASCII JSON line {"code":0,"drafts":[...]}. Refusals print nothing to stdout and one
# line "<cause>. <fix hint>" to stderr:
#   1 station incomplete/unexpected error (a fixed, path-free line)
#   2 bad or missing arguments / invalid expected UTC offset
#   3 station-root safety refusal
#   4 unconverted, stale (source_digest differs) or inconsistent run artifacts, or a draft outside the schema
#   5 the run's files exceed the verification budget: 1024 MiB hashed in each of the two source-digest passes

$arguments = $args
try {
    . (Join-Path $PSScriptRoot 'drs-entry.ps1')
} catch {
    [Console]::Error.WriteLine('The station is incomplete: tools/drs-entry.ps1 did not load. Reinstall the pinned station release.')
    exit 1
}

Invoke-DrsEntry -SuccessFromBody -Body {
    $usage = 'Use: draft-findings.ps1 -RunFolder <finished LBA run folder> -StationRoot <station root> [-ExpectUtcOffset <+hh:mm>].'
    $tokens = [Collections.Generic.List[string]]::new()
    for ($i = 0; $i -lt $arguments.Count; $i++) {
        $tokens.Add([string] $arguments[$i])
        if ([string] $arguments[$i] -eq '-ExpectUtcOffset' -and $i + 2 -lt $arguments.Count -and
            [string] $arguments[$i + 1] -match '^-\d+$' -and [string] $arguments[$i + 2] -match '^\d') {
            $tokens.Add(('{0}:{1}' -f $arguments[$i + 1], $arguments[$i + 2]))
            $i += 2
        }
    }
    try {
        $options = Read-DrsArguments $tokens.ToArray() @{
            RunFolder = 'Value'; StationRoot = 'Value'; ExpectUtcOffset = 'Value'
        } $usage
    } catch {
        Stop-DrsEntry $DrsExit.Arguments "Bad arguments. $usage Nothing was checked or written."
    }
    $runFolder = [string] $options['RunFolder']
    if ([string]::IsNullOrWhiteSpace($runFolder)) {
        Stop-DrsEntry $DrsExit.Arguments "Supply -RunFolder. $usage Nothing was checked or written."
    }
    $stationRoot = [string] $options['StationRoot']
    if ([string]::IsNullOrWhiteSpace($stationRoot)) {
        Stop-DrsEntry $DrsExit.Arguments "Supply -StationRoot. $usage Nothing was checked or written."
    }
    $request = @{ action = 'draft-findings'; runFolder = $runFolder; stationRoot = $stationRoot }
    if ($options.ContainsKey('ExpectUtcOffset')) { $request['expectUtcOffset'] = [string] $options['ExpectUtcOffset'] }
    Invoke-DrsNode $request -Raw -FailureLine 'The station is incomplete: the findings module could not be loaded. Reinstall the pinned station release and retry.'
}
