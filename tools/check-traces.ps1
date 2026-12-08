# Checks an LBA run's DETT and NI I/O Trace files and their timing before the run is opened in DIAdem
# (DRS-REQ-024). LBA runs:
#
#   powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File <station>\tools\check-traces.ps1
#       -RunFolder <finished LBA run folder> [-ExpectUtcOffset <+hh:mm>]
#
# It reads the run's NITraces folder with the station converter's own rules (ADR-0014, ADR-0005), so a check
# without a fail finding means that tools/open-review.ps1 will not refuse to convert the run for a trace reason.
# -ExpectUtcOffset is the host's UTC offset at the capture start; the DETT pair's offset must agree with it. LBA may
# pass it as -ExpectUtcOffset -05:00 or -ExpectUtcOffset:-05:00. The run folder is only read. Nothing is written
# anywhere: there is no station root, and DIAdem is neither detected nor contacted.
#
# On success it exits 0 and writes exactly one line to stdout, the JSON result {"code":0,"check":{...}} of schema
# drs-trace-check@1 (README.md, "Check a run's traces before DIAdem"), whatever its verdict: pass, warn or fail. On
# failure it writes nothing to stdout and one line "<cause>. <fix hint>" to stderr, and exits:
#
#   0  Checked; the verdict is in the result.
#   1  Station installation or unexpected error: Node.js 24 or later not on PATH, or a station file missing.
#   2  Bad arguments: no -RunFolder, a run folder that is not an absolute local path or not a folder, or an
#      -ExpectUtcOffset that is not +hh:mm or -hh:mm from -12:00 to +14:00.
#   4  The run folder is not a finished LBA run: not named run-<uuid>, or its capture.json is missing or refused.
#
# The codes are those of tools/open-review.ps1, shared through tools/drs-entry.ps1; codes 3 and 5 to 8 concern the
# station root and DIAdem, which the check never uses. The table is also under DRS-REQ-024 in
# docs/requirements/srs.md.

$arguments = $args
try {
    . (Join-Path $PSScriptRoot 'drs-entry.ps1')
} catch {
    [Console]::Error.WriteLine('The station is incomplete: tools/drs-entry.ps1 did not load. Reinstall the pinned station release.')
    exit 1
}

Invoke-DrsEntry -SuccessFromBody -Body {
    $usage = 'Use: check-traces.ps1 -RunFolder <finished LBA run folder> [-ExpectUtcOffset <+hh:mm>].'
    # PowerShell -File reads an offset west of UTC such as -05:00 as a parameter with its value and passes -05 and 00;
    # join them again after -ExpectUtcOffset. -ExpectUtcOffset:-05:00 arrives whole.
    $tokens = [Collections.Generic.List[string]]::new()
    for ($i = 0; $i -lt $arguments.Count; $i++) {
        $tokens.Add([string] $arguments[$i])
        if ([string] $arguments[$i] -eq '-ExpectUtcOffset' -and $i + 2 -lt $arguments.Count -and
            [string] $arguments[$i + 1] -match '^-\d+$' -and [string] $arguments[$i + 2] -match '^\d') {
            $tokens.Add(('{0}:{1}' -f $arguments[$i + 1], $arguments[$i + 2]))
            $i += 2
        }
    }
    $options = Read-DrsArguments $tokens.ToArray() @{ RunFolder = 'Value'; ExpectUtcOffset = 'Value' } $usage
    $runFolder = [string] $options['RunFolder']
    if ([string]::IsNullOrWhiteSpace($runFolder)) {
        Stop-DrsEntry $DrsExit.Arguments "Supply -RunFolder. $usage Nothing was checked or written."
    }
    $request = @{ action = 'check-traces'; runFolder = $runFolder }
    if ($options.ContainsKey('ExpectUtcOffset')) { $request['expectUtcOffset'] = [string] $options['ExpectUtcOffset'] }
    Invoke-DrsNode $request -Raw
}
