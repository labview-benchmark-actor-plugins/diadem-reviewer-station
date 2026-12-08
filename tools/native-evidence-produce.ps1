# Writes the A5 and A6 received files of the native evidence gate (DRS-REQ-025, ADR-0022 decision 6, #49) for one
# real run, from a clean checkout of the commit under test, on a laptop with a licensed DIAdem:
#
#   powershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File tools\native-evidence-produce.ps1
#       -RunFolder <finished LBA run folder> -StationRoot <new empty station root>
#       -A5Received <empty directory outside git> -A6Received <empty directory outside git>
#
# 1. tools/native-evidence-produce.mjs preflight: the checkout has no change or untracked file, both received
#    directories exist outside every git working tree, the run folder and the station root and hold no received file,
#    and every output name keeps the name rule of tools/native-evidence.mjs. A refusal is one line and nothing is
#    written.
# 2. It refuses while any DIAdem runs, so it starts, uses and closes only its own DIAdem.
# 3. tools/open-review.ps1 opens the run through the production route (DRS-REQ-018).
# 4. diadem/evidence.vbs, started with ScriptStart over DIAdem.ToCommand as tools/diadem-agent.ps1 starts
#    diadem/agent-bridge.vbs, moves the review's cursor to the two fixed positions (open, mid) and writes the state
#    files and two PNG images into a staging folder in the user's temp folder.
# 5. DIAdem is closed without saving: the automation is released with bDontCloseApplication TRUE, then this DIAdem is
#    asked to close and its own exit prompts are answered "OK" and "Exit and Do Not Save".
# 6. tools/native-evidence-produce.mjs finalize writes diadem-open.received.json, diadem-mid.received.json,
#    view.received.png and report-e5.received.png, and the staging folder is removed.
#
# The run folder is only read. On success it writes one line to stdout, "Received files written for <commit>";
# on failure one line "<cause>. <fix hint>" to stderr, with the exit codes of tools/drs-entry.ps1 (1 for a refusal
# of the evidence checks or a DIAdem step, 2 for bad arguments).

$arguments = $args
try {
    . (Join-Path $PSScriptRoot 'drs-entry.ps1')
} catch {
    [Console]::Error.WriteLine('The station is incomplete: tools/drs-entry.ps1 did not load. Use a full checkout.')
    exit 1
}

$DrsEvidenceScript = Join-Path (Split-Path -Parent $PSScriptRoot) 'diadem\evidence.vbs'
$DrsEvidenceNode = Join-Path $PSScriptRoot 'native-evidence-produce.mjs'

function ConvertTo-DrsHex([string] $Text) {
    return -join ($Text.ToCharArray() | ForEach-Object { ([int] $_).ToString('X4') })
}

function ConvertFrom-DrsHex([string] $Hex) {
    if ($Hex -notmatch '^(?:[0-9A-F]{4})*$') { return $Hex }
    return -join ([regex]::Matches($Hex, '.{4}') | ForEach-Object { [char] [Convert]::ToInt32($_.Value, 16) })
}

# Runs a child process and returns its exit code and its stdout and stderr as one line. drs-entry.ps1 sets
# $ErrorActionPreference to Stop, under which Windows PowerShell 5.1 turns the first stderr line of `& exe 2>&1` into
# a terminating RemoteException; here the preference is Continue, so stderr is only output.
function Invoke-DrsChild([string] $File, [string[]] $ChildArguments) {
    $ErrorActionPreference = 'Continue'
    $output = & $File @ChildArguments 2>&1
    $code = $LASTEXITCODE
    $out = @($output | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | ForEach-Object { [string] $_ }) -join ' '
    $err = @($output | Where-Object { $_ -is [Management.Automation.ErrorRecord] } | ForEach-Object { $_.Exception.Message }) -join ' '
    $text = ($output | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string] $_ } }) -join ' '
    return [pscustomobject]@{ Code = $code; Out = (Format-DrsLine $out); Err = (Format-DrsLine $err); Line = (Format-DrsLine $text) }
}

# Runs tools/native-evidence-produce.mjs; its refusal line (stdout, or stderr for a usage error) becomes this entry's
# failure.
function Invoke-DrsEvidenceNode([string[]] $NodeArguments) {
    $node = Get-Command -Name node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $node) { Stop-DrsEntry $DrsExit.Station 'Node.js is not on PATH. Install Node.js 24 or later and retry.' }
    $child = Invoke-DrsChild $node.Source (@($DrsEvidenceNode) + $NodeArguments)
    if ($child.Code -ne 0) { Stop-DrsEntry $DrsExit.Station $(if ($child.Out) { $child.Out } else { $child.Err }) }
    return $child.Out
}

function Invoke-DrsEvidenceScript($Automation, [string] $Procedure) {
    if ($Automation.CmdExecuteSync(('ScriptStart("{0}", "{1}")' -f $DrsEvidenceScript, $Procedure)) -ne 1) {
        Stop-DrsEntry $DrsExit.NotConfirmed "DIAdem refused ScriptStart of $Procedure. See the DIAdem window; no received file was written."
    }
}

# Answers DIAdem's exit prompts of the one process $Id: a " DIAdem" message box with OK and the "Exit DIAdem" dialog with
# "Exit and Do Not Save". Nothing is ever saved. The buttons expose no UI Automation pattern and a UI Automation walk of
# the main window takes minutes (the VIEW channel table), so it uses Win32: the process's top-level windows, their
# Button children by text, and BM_CLICK. When no prompt shows after 3 s it asks the main window to close (WM_CLOSE).
# Returns once the process has ended, or $false after $Seconds.
function Close-DrsDIAdem([int] $Id, [int] $Seconds = 90) {
    if (-not ('DrsEvidenceWin32' -as [type])) {
        Add-Type -TypeDefinition @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class DrsEvidenceWin32 {
    delegate bool Visit(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
    static string Text(IntPtr window) { var s = new StringBuilder(512); GetWindowText(window, s, 512); return s.ToString(); }
    static string Class(IntPtr window) { var s = new StringBuilder(256); GetClassName(window, s, 256); return s.ToString(); }
    // Clicks the button of the first prompt found; returns "title / button", or null when no prompt is shown.
    public static string AnswerPrompt(uint id) {
        string answered = null;
        EnumWindows((window, data) => {
            uint process; GetWindowThreadProcessId(window, out process);
            if (process != id || !IsWindowVisible(window) || Class(window) != "#32770") return true;
            string title = Text(window);
            string want = title == "Exit DIAdem" ? "Exit and Do Not Save" : title == " DIAdem" ? "OK" : null;
            if (want == null) return true;
            EnumChildWindows(window, (child, d) => {
                if (Class(child) == "Button" && Text(child).Replace("&", "") == want) {
                    PostMessage(child, 0x00F5, IntPtr.Zero, IntPtr.Zero);
                    answered = title.Trim() + " / " + want;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return answered == null;
        }, IntPtr.Zero);
        return answered;
    }
    // Posts WM_CLOSE to the process's DIAdem main window (class MainWin), also when DIAdem runs hidden.
    public static int CloseMain(uint id) {
        int count = 0;
        EnumWindows((window, data) => {
            uint process; GetWindowThreadProcessId(window, out process);
            if (process == id && Class(window) == "MainWin") {
                PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
                count++;
            }
            return true;
        }, IntPtr.Zero);
        return count;
    }
}
"@
    }
    $closeAsked = $false
    $start = [DateTime]::UtcNow
    while (([DateTime]::UtcNow - $start).TotalSeconds -lt $Seconds) {
        $process = Get-Process -Id $Id -ErrorAction SilentlyContinue
        if ($null -eq $process -or $process.HasExited) { return $true }
        $answered = [DrsEvidenceWin32]::AnswerPrompt([uint32] $Id)
        if ($null -eq $answered -and -not $closeAsked -and ([DateTime]::UtcNow - $start).TotalSeconds -ge 3) {
            $closeAsked = [DrsEvidenceWin32]::CloseMain([uint32] $Id) -gt 0
        }
        Start-Sleep -Milliseconds 1000
    }
    return $false
}

# The failure to report when a step failed and DIAdem then did not close: the step's cause and exit code, as
# Invoke-DrsEntry would report them, followed by the instruction to close DIAdem without saving.
function Get-DrsNotClosedFailure([Exception] $Failure) {
    $known = Get-DrsFailure $Failure
    if ($null -ne $known) {
        $code = [int] $known.Data['DrsExitCode']
        $cause = $known.Message
    } else {
        $code = $DrsExit.Station
        $cause = Join-DrsCause 'The station failed unexpectedly' $Failure.Message 'Reinstall the pinned station release and retry.'
    }
    $exception = [InvalidOperationException]::new((Format-DrsLine "$cause DIAdem did not close either: close it without saving."), $Failure)
    $exception.Data['DrsExitCode'] = $code
    return $exception
}

# The DIAdem this invocation started: the one process whose start is at or after $Since, taken just before
# tools/open-review.ps1 ran. A DIAdem started earlier, or one whose start cannot be read, is not ours and is never
# closed. With none, nothing is closed; with two or more, which one is ours is unknown, so nothing is closed and the
# entry stops.
function Select-DrsOwnedDIAdem([datetime] $Since) {
    $started = @(@(Get-DrsDIAdemInstances) | Where-Object {
        $start = $null
        try { $start = $_.StartTime } catch { }
        $null -ne $start -and $start -ge $Since
    })
    if ($started.Count -gt 1) {
        Stop-DrsEntry $DrsExit.Session ('{0} DIAdem processes (ids {1}) started while the review opened, so this tool closes none. Close each without saving; no received file was written.' -f $started.Count, (($started | ForEach-Object { $_.Id }) -join ', '))
    }
    if ($started.Count -eq 1) { return $started[0] }
    return $null
}

function Read-DrsEvidenceArguments([object[]] $Arguments, [string[]] $Names, [string] $Usage) {
    $options = @{}
    for ($i = 0; $i -lt $Arguments.Count; $i++) {
        $token = [string] $Arguments[$i]
        if ($token -notmatch '^-([A-Za-z0-9]+)(:(.*))?$') { Stop-DrsEntry $DrsExit.Arguments "Unexpected argument '$token'. $Usage" }
        $name = @($Names | Where-Object { $_ -eq $Matches[1] })
        if ($name.Count -ne 1) { Stop-DrsEntry $DrsExit.Arguments "Unknown parameter '-$($Matches[1])'. $Usage" }
        $name = $name[0]
        if ($options.ContainsKey($name)) { Stop-DrsEntry $DrsExit.Arguments "-$name is given twice. $Usage" }
        if ($Matches[2]) {
            $options[$name] = $Matches[3]
        } elseif ($i + 1 -lt $Arguments.Count) {
            $i++
            $options[$name] = [string] $Arguments[$i]
        } else {
            Stop-DrsEntry $DrsExit.Arguments "-$name needs a value. $Usage"
        }
    }
    foreach ($name in $Names) {
        if ([string]::IsNullOrWhiteSpace([string] $options[$name])) { Stop-DrsEntry $DrsExit.Arguments "-$name is required. $Usage" }
    }
    return $options
}

# Opens the run with $OpenReview in a 64-bit Windows PowerShell, runs diadem/evidence.vbs in that DIAdem and closes it
# without saving; returns the staging folder holding DIAdem's files. Every failure after the launch, including a refusal
# of $OpenReview, still reaches the close of the DIAdem this call started (Select-DrsOwnedDIAdem).
function Invoke-DrsEvidenceSession([string] $RunFolder, [string] $StationRoot, [string] $OpenReview) {
    $host64 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    # Not below the station root: DIAdem's image export writes nothing below a folder whose name starts with a dot.
    $staging = Join-Path ([IO.Path]::GetFullPath([IO.Path]::GetTempPath())) ('drs-evidence-staging-' + [guid]::NewGuid().ToString('N'))
    $diademProcess = $null
    $result = $null
    $failure = $null
    $launchedAt = [DateTime]::Now
    try {
        try {
            $open = Invoke-DrsChild $host64 @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', $OpenReview,
                '-RunFolder', $RunFolder, '-StationRoot', $StationRoot)
        } finally {
            $diademProcess = Select-DrsOwnedDIAdem $launchedAt
        }
        if ($open.Code -ne 0 -or $open.Line -notmatch 'DRS Review opened') {
            Stop-DrsEntry $DrsExit.NotConfirmed ('tools/open-review.ps1 did not open the run (exit {0}): {1}' -f $open.Code, $open.Line)
        }
        $null = New-Item -ItemType Directory -Path $staging
        $diadem = $null
        try {
            $diadem = New-DrsAutomation
            $diadem.bDontCloseApplication = $true
            Invoke-DrsEvidenceScript $diadem 'DrsEvidenceInit'
            Set-DrsVariable $diadem 'DrsEvidenceFolder' (ConvertTo-DrsHex $staging)
            Set-DrsVariable $diadem 'DrsEvidenceOut' 'pending'
            Invoke-DrsEvidenceScript $diadem 'DrsEvidenceRun'
            $out = $null
            if ($diadem.VariantVarGet('DrsEvidenceOut', [ref] $out) -ne 1) { Stop-DrsEntry $DrsExit.NotConfirmed 'DIAdem did not return DrsEvidenceOut.' }
            $out = [string] $out
        } finally {
            # bDontCloseApplication stays True: with False the release itself waits on DIAdem's exit prompt.
            # Close-DrsDIAdem closes DIAdem below and answers that prompt.
            if ($null -ne $diadem -and [Runtime.InteropServices.Marshal]::IsComObject($diadem)) {
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($diadem)
                $diadem = $null
            }
        }
        if ($out -ne 'ok') {
            $parts = $out -split "`t", 3
            $detail = if ($parts.Count -eq 3) { '{0}: {1}' -f $parts[1], (ConvertFrom-DrsHex $parts[2]) } else { $out }
            Stop-DrsEntry $DrsExit.NotConfirmed "diadem/evidence.vbs refused ($detail). No received file was written."
        }
        $result = 'ready'
    } catch {
        $failure = $_.Exception
        throw
    } finally {
        [GC]::Collect()
        [GC]::WaitForPendingFinalizers()
        $closed = $true
        if ($null -ne $diademProcess) { $closed = Close-DrsDIAdem $diademProcess.Id }
        if (-not $closed -and $null -ne $result) {
            Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
            Stop-DrsEntry $DrsExit.Session 'DIAdem did not close. Close it without saving; no received file was written.'
        }
        if ($null -eq $result) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
        if (-not $closed -and $null -ne $failure) { throw (Get-DrsNotClosedFailure $failure) }
    }
    return $staging
}
Invoke-DrsEntry -SuccessFromBody -Body {
    $usage = 'Use: native-evidence-produce.ps1 -RunFolder <finished LBA run folder> -StationRoot <station root> -A5Received <dir> -A6Received <dir>.'
    # As Read-DrsArguments of tools/drs-entry.ps1, whose names have no digits.
    $options = Read-DrsEvidenceArguments $arguments @('RunFolder', 'StationRoot', 'A5Received', 'A6Received') $usage
    $a5 = [string] $options['A5Received']
    $a6 = [string] $options['A6Received']
    $null = Invoke-DrsEvidenceNode @('preflight', '--a5-received', $a5, '--a6-received', $a6,
        '--forbid', [string] $options['RunFolder'], '--forbid', [string] $options['StationRoot'])
    $commit = (& git -C (Split-Path -Parent $PSScriptRoot) rev-parse --verify 'HEAD^{commit}').Trim()
    if ($LASTEXITCODE -ne 0) { Stop-DrsEntry $DrsExit.Station 'git cannot read HEAD. Run from a git checkout of the commit under test.' }
    Assert-Drs64BitHost
    if (-not (Test-Path -LiteralPath $DrsEvidenceScript -PathType Leaf)) { Stop-DrsEntry $DrsExit.Station 'diadem/evidence.vbs is missing. Use a full checkout.' }
    if (@(Get-DrsDIAdemInstances).Count -gt 0) {
        Stop-DrsEntry $DrsExit.Session 'A DIAdem is running. Close every DIAdem first; this tool starts and closes its own. No received file was written.'
    }
    $stationRoot = [string] $options['StationRoot']
    if (-not (Test-Path -LiteralPath $stationRoot -PathType Container)) { Stop-DrsEntry $DrsExit.StationRoot 'The station root is not a folder. Create an empty one and retry.' }
    $staging = Invoke-DrsEvidenceSession ([string] $options['RunFolder']) $stationRoot (Join-Path $PSScriptRoot 'open-review.ps1')
    try {
        $null = Invoke-DrsEvidenceNode @('finalize', '--commit', $commit, '--staging', $staging, '--a5-received', $a5, '--a6-received', $a6,
            '--forbid', [string] $options['RunFolder'], '--forbid', $stationRoot)
    } finally {
        Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
    "Received files written for $commit"
}
