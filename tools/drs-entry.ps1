# Shared by the station's LBA entries, tools/open-review.ps1 and tools/open-requirements.ps1 (#63), and
# tools/check-traces.ps1 (DRS-REQ-024): the exit codes, the one line of cause, the Node.js step
# (tools/drs-entry.mjs) and the live route to DIAdem: DIAdem.ToCommand and ScriptStart of diadem/launch.vbs
# (DRS-REQ-015). Dot-source it from an entry script; it is not a command.
#
# The exit codes are documented in tools/open-review.ps1 and under DRS-REQ-018 in docs/requirements/srs.md.
# A failure writes one line "<cause>. <fix hint>" to stderr and nothing to stdout.
#
# DRS_DIADEM_STUB (tests only; never set it on a station) names a folder of stand-ins: registration.json for the
# Node.js step, and automation.ps1, dot-sourced here, which defines Get-DrsDIAdemInstances,
# Test-DrsAutomationRegistered and New-DrsAutomation and may set $DrsLaunchMutexName. While it is set, the real
# process list, class registration and DIAdem.ToCommand are unreachable.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch { }

$DrsExit = @{
    Opened = 0; Station = 1; Arguments = 2; StationRoot = 3; Conversion = 4
    Unsupported = 5; Unregistered = 6; Session = 7; NotConfirmed = 8
}
$DrsLaunchMutexName = 'Local\DRS.ReviewLaunch'
# diadem/review.vbs (DrsSessionRefusal) starts each refusal of a session that cannot take the review with this.
# DIAdem puts its own words before the description of an error raised in a registered user command, such as
# "Incorrect instruction or user command. In <review.vbs> (line: 4, column: 25): ", so it is found anywhere.
$DrsSessionMarker = '[DRS-SESSION]'

function Format-DrsLine([string] $Text) { return ($Text -replace '\s+', ' ').Trim() }

function Stop-DrsEntry([int] $Code, [string] $Message) {
    $exception = [InvalidOperationException]::new((Format-DrsLine $Message))
    $exception.Data['DrsExitCode'] = $Code
    throw $exception
}

function Join-DrsCause([string] $Cause, [string] $Detail, [string] $Hint) {
    return '{0}: {1}. {2}' -f $Cause, ((Format-DrsLine $Detail) -replace '[\s.]+$', ''), $Hint
}

function Get-DrsFailure([Exception] $Exception) {
    for ($e = $Exception; $null -ne $e; $e = $e.InnerException) {
        if ($e.Data.Contains('DrsExitCode')) { return $e }
    }
    return $null
}

# Runs the entry's body and ends the process: exit 0 with exactly $Success on stdout, or the failure's code with its
# one line on stderr. Pipeline output of the body is discarded, so nothing else reaches stdout. With
# -SuccessFromBody the success line is the body's last output instead (tools/check-traces.ps1 prints its result).
function Invoke-DrsEntry([scriptblock] $Body, [string] $Success, [switch] $SuccessFromBody) {
    $code = $DrsExit.Opened
    try {
        $output = @(& $Body)
        if ($SuccessFromBody) { $Success = if ($output.Count -gt 0) { [string] $output[-1] } else { '' } }
    } catch {
        $known = Get-DrsFailure $_.Exception
        if ($null -ne $known) {
            $code = [int] $known.Data['DrsExitCode']
            $line = $known.Message
        } else {
            $code = $DrsExit.Station
            $line = Join-DrsCause 'The station failed unexpectedly' $_.Exception.Message 'Reinstall the pinned station release and retry.'
        }
    }
    if ($code -eq $DrsExit.Opened) { [Console]::Out.WriteLine($Success) } else { [Console]::Error.WriteLine($line) }
    exit $code
}

# Reads -Name value, -Name:value and switch arguments, so that a malformed command line is one refusal line
# (code 2) rather than PowerShell's binding error. $Parameters maps each name to 'Value' or 'Switch'.
function Read-DrsArguments([object[]] $Arguments, [hashtable] $Parameters, [string] $Usage) {
    $options = @{}
    for ($i = 0; $i -lt $Arguments.Count; $i++) {
        $token = [string] $Arguments[$i]
        if ($token -notmatch '^-([A-Za-z]+)(:(.*))?$') {
            Stop-DrsEntry $DrsExit.Arguments "Unexpected argument '$token'. $Usage"
        }
        $name = @($Parameters.Keys | Where-Object { $_ -eq $Matches[1] })
        $inline = if ($Matches[2]) { $Matches[3] } else { $null }
        if ($name.Count -ne 1) { Stop-DrsEntry $DrsExit.Arguments "Unknown parameter '-$($Matches[1])'. $Usage" }
        $name = $name[0]
        if ($options.ContainsKey($name)) { Stop-DrsEntry $DrsExit.Arguments "-$name is given twice. $Usage" }
        if ($Parameters[$name] -eq 'Switch') {
            if ($null -eq $inline -or $inline -match '^\$?true$') { $options[$name] = $true }
            elseif ($inline -match '^\$?false$') { $options[$name] = $false }
            else { Stop-DrsEntry $DrsExit.Arguments "-$name takes no value. $Usage" }
        } elseif ($null -ne $inline) {
            $options[$name] = $inline
        } elseif ($i + 1 -lt $Arguments.Count) {
            $i++
            $options[$name] = [string] $Arguments[$i]
        } else {
            Stop-DrsEntry $DrsExit.Arguments "-$name needs a value. $Usage"
        }
    }
    return $options
}

function Assert-Drs64BitHost {
    if (-not [Environment]::Is64BitProcess) {
        Stop-DrsEntry $DrsExit.Unregistered '32-bit PowerShell cannot reach the 64-bit DIAdem automation. Run 64-bit Windows PowerShell and retry.'
    }
}

# Runs tools/drs-entry.mjs with one JSON request and returns its result; a refusal becomes the entry's failure. With
# -Raw it returns the result's JSON line as Node.js wrote it. -FailureLine replaces the Node.js step's own error
# detail, which can hold install paths, with a fixed line when Node.js gives no result.
function Invoke-DrsNode([hashtable] $Request, [switch] $Raw, [string] $FailureLine) {
    $node = Get-Command -Name node -CommandType Application -ErrorAction SilentlyContinue |
        Where-Object { $_.Extension -eq '.exe' -or $_.Extension -eq '' } | Select-Object -First 1
    if ($null -eq $node) { Stop-DrsEntry $DrsExit.Station 'Node.js is not on PATH. Install Node.js 24 or later and retry.' }
    $utf8 = [Text.UTF8Encoding]::new($false)
    $start = [Diagnostics.ProcessStartInfo]::new($node.Source)
    $start.Arguments = '"{0}"' -f (Join-Path $PSScriptRoot 'drs-entry.mjs')
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = $utf8
    $start.StandardErrorEncoding = $utf8
    $process = [Diagnostics.Process]::Start($start)
    try {
        $errors = $process.StandardError.ReadToEndAsync()
        $bytes = $utf8.GetBytes((ConvertTo-Json -InputObject $Request -Compress))
        try {
            $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
            $process.StandardInput.Close()
        } catch {
            # Node.js that exits without reading the request (no tools/drs-entry.mjs) ends the pipe; with -FailureLine
            # that is the same failure as no result, and the fixed line below reports it.
            if (-not $FailureLine) { throw }
            try { $process.StandardInput.Dispose() } catch { }
        }
        $output = $process.StandardOutput.ReadToEnd()
        $process.WaitForExit()
        $exitCode = $process.ExitCode
        $stderr = $errors.Result
    } finally { $process.Dispose() }
    $result = $null
    try { $result = $output | ConvertFrom-Json } catch { }
    if ($null -eq $result -or $null -eq $result.PSObject.Properties['code'] -or [int] $result.code -ne $exitCode) {
        if ($FailureLine) { Stop-DrsEntry $DrsExit.Station $FailureLine }
        $detail = Format-DrsLine $stderr
        if ($detail.Length -gt 300) { $detail = $detail.Substring(0, 300) }
        if (-not $detail) { $detail = "exit code $exitCode" }
        Stop-DrsEntry $DrsExit.Station (Join-DrsCause "The station's Node.js step failed" $detail 'Check Node.js 24 or later on PATH and reinstall the pinned station release.')
    }
    if ([int] $result.code -ne 0) { Stop-DrsEntry ([int] $result.code) ([string] $result.message) }
    if ($Raw) { return $output.Trim() }
    return $result
}

function Get-DrsDIAdemInstances { return [Diagnostics.Process]::GetProcessesByName('DIAdem') }
function Test-DrsAutomationRegistered { return $null -ne [type]::GetTypeFromProgID('DIAdem.ToCommand') }
function New-DrsAutomation { return New-Object -ComObject DIAdem.ToCommand }

if ($env:DRS_DIADEM_STUB) {
    function Get-DrsDIAdemInstances { Stop-DrsEntry $DrsExit.Station 'The DIAdem stub has no Get-DrsDIAdemInstances.' }
    function Test-DrsAutomationRegistered { Stop-DrsEntry $DrsExit.Station 'The DIAdem stub has no Test-DrsAutomationRegistered.' }
    function New-DrsAutomation { Stop-DrsEntry $DrsExit.Station 'The DIAdem stub has no New-DrsAutomation.' }
    . (Join-Path $env:DRS_DIADEM_STUB 'automation.ps1')
}

function Invoke-DrsCommand($Automation, [string] $Command) {
    if ($Automation.bInterfaceLocked) {
        Stop-DrsEntry $DrsExit.Session 'DIAdem is busy. Finish the current operation in DIAdem and retry; existing data was not cleared.'
    }
    if ($Automation.CmdExecuteSync($Command) -ne 1) {
        Stop-DrsEntry $DrsExit.NotConfirmed 'DIAdem refused the review command. See the DIAdem window for the cause and retry; existing data was not cleared.'
    }
}

# $Value is passed as given: text stays text and a double stays a double, so no culture formats a number.
function Set-DrsVariable($Automation, [string] $Name, $Value) {
    if ($Automation.VariantVarSet($Name, $Value) -ne 1) {
        Stop-DrsEntry $DrsExit.NotConfirmed "DIAdem did not accept $Name. See the DIAdem window and retry; no review was opened."
    }
}

# Returns the full path of diadem/launch.vbs once it and the layout's scripts, which it loads with ScriptCmdAdd
# (diadem/review.vbs, diadem/report.vbs and diadem/compare.vbs, or diadem/requirements.vbs), are all installed; otherwise refuses the
# incomplete station (code 1) before DIAdem is contacted.
function Get-DrsLaunchScript([string] $Layout = 'review') {
    $folder = Join-Path (Split-Path -Parent $PSScriptRoot) 'diadem'
    $layoutScripts = if ($Layout -eq 'requirements') { @('requirements.vbs') } else { @('review.vbs', 'report.vbs', 'compare.vbs') }
    foreach ($name in @('launch.vbs') + $layoutScripts) {
        if (-not (Test-Path -LiteralPath (Join-Path $folder $name) -PathType Leaf)) {
            Stop-DrsEntry $DrsExit.Station "The station is incomplete: diadem/$name is missing. Reinstall the pinned station release."
        }
    }
    return (Get-Item -LiteralPath (Join-Path $folder 'launch.vbs')).FullName
}

# Opens a converted run.tdms through the live route and returns only after DIAdem reports the layout built
# (DrsLaunchResult 'opened'). The whole transaction holds a Windows-session mutex. With -AllowOpenDIAdem an open
# DIAdem in this Windows session is used; diadem/review.vbs refuses it unless its Data Portal is empty. With no
# DIAdem open, DIAdem.ToCommand starts one that stays hidden and holds only what DIAdem loads at startup, such as
# its example data; the entry shows it and diadem/launch.vbs empties its Data Portal (DrsLaunchFresh) while it is
# still the only DIAdem. -Compare (E4) holds run B's Tdms, the Anchor text and both anchor instants, AnchorA and
# AnchorB, which diadem/launch.vbs passes to DrsCompareOpen once run A's review is open.
function Invoke-DrsLiveReview([string] $Tdms, [bool] $AllowOpenDIAdem, [string] $Layout = 'review', [hashtable] $Compare = $null) {
    $layoutName = if ($Layout -eq 'requirements') { 'requirements review' } else { 'review' }
    $openProcedure = if ($Layout -eq 'requirements') { 'DrsLaunchOpenRequirements' } else { 'DrsLaunchOpen' }
    $launch = Get-DrsLaunchScript $Layout
    if (-not (Test-DrsAutomationRegistered)) {
        Stop-DrsEntry $DrsExit.Unregistered 'DIAdem automation (DIAdem.ToCommand) is not registered for this PowerShell. Repair the 64-bit DIAdem installation and run 64-bit Windows PowerShell.'
    }
    $mutex = [Threading.Mutex]::new($false, $DrsLaunchMutexName)
    $ownsMutex = $false
    try {
        try {
            $ownsMutex = $mutex.WaitOne(0)
        } catch [Threading.AbandonedMutexException] {
            $ownsMutex = $true
            Stop-DrsEntry $DrsExit.Session 'A previous DRS launch stopped unexpectedly. Inspect DIAdem before retrying; no review command was sent.'
        }
        if (-not $ownsMutex) {
            Stop-DrsEntry $DrsExit.Session 'Another DRS review launch is in progress in this Windows session. Wait for it to finish and retry; no review command was sent.'
        }
        # Multiple TOCommand objects need not mean multiple DIAdem instances.
        $instances = @(Get-DrsDIAdemInstances)
        if ($instances.Count -gt 0 -and -not $AllowOpenDIAdem) {
            Stop-DrsEntry $DrsExit.Session 'DIAdem is already open. No review command was sent. Use -UseOpenDIAdem only in an idle review session with an empty Data Portal.'
        }
        if ($instances.Count -gt 1 -or ($instances.Count -eq 1 -and
            $instances[0].SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId)) {
            Stop-DrsEntry $DrsExit.Session 'Cannot identify a single DIAdem instance in this Windows session. Close the other DIAdem instances and retry; no review command was sent.'
        }
        $started = $instances.Count -eq 0
        try {
            $diadem = New-DrsAutomation
        } catch {
            Stop-DrsEntry $DrsExit.NotConfirmed (Join-DrsCause 'DIAdem automation did not start' $_.Exception.GetBaseException().Message 'Check that DIAdem starts normally, then retry.')
        }
        # A DIAdem the user opened while DIAdem.ToCommand was starting one can be the instance it reached: only a
        # started DIAdem that is still the only one is emptied; otherwise diadem/review.vbs refuses a full Data Portal.
        $fresh = $started -and @(Get-DrsDIAdemInstances).Count -eq 1
        try {
            $diadem.bDontCloseApplication = $true
            # NI's documented call to show a DIAdem started through DIAdem.ToCommand.
            if ($started) { Invoke-DrsCommand $diadem "wndshow('shell','normal')" }
            # CmdExecuteSync runs DIAdem commands only: a user command such as DrsOpenReview is
            # "Undefined command" there, and the call can still return 1 once that error is dismissed.
            # Windows file names cannot contain the double quote used for its string arguments.
            Invoke-DrsCommand $diadem ('ScriptStart("{0}", "DrsLaunchInit")' -f $launch)
            Set-DrsVariable $diadem 'DrsLaunchTdms' $Tdms
            Set-DrsVariable $diadem 'DrsLaunchFresh' $(if ($fresh) { '1' } else { '0' })
            Set-DrsVariable $diadem 'DrsLaunchResult' 'pending'
            if ($null -ne $Compare) {
                Set-DrsVariable $diadem 'DrsLaunchCompareTdms' $Compare.Tdms
                Set-DrsVariable $diadem 'DrsLaunchCompareAnchor' $Compare.Anchor
                Set-DrsVariable $diadem 'DrsLaunchAnchorA' ([double] $Compare.AnchorA)
                Set-DrsVariable $diadem 'DrsLaunchAnchorB' ([double] $Compare.AnchorB)
            }
            Invoke-DrsCommand $diadem ('ScriptStart("{0}", "{1}")' -f $launch, $openProcedure)
            $result = $null
            if ($diadem.VariantVarGet('DrsLaunchResult', [ref] $result) -ne 1) { $result = 'unreadable' }
        } catch {
            if ($null -ne (Get-DrsFailure $_.Exception)) { throw }
            Stop-DrsEntry $DrsExit.NotConfirmed (Join-DrsCause 'DIAdem automation failed' $_.Exception.GetBaseException().Message 'See the DIAdem window and retry; existing data was not cleared.')
        } finally {
            if ($null -ne $diadem -and [Runtime.InteropServices.Marshal]::IsComObject($diadem)) {
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($diadem)
            }
        }
        $result = [string] $result
        if ($result -like 'error: *') {
            $cause = Format-DrsLine $result.Substring(7)
            # The layout script marks session refusals; they carry their own fix hint.
            $marker = $cause.IndexOf($DrsSessionMarker, [StringComparison]::Ordinal)
            if ($marker -ge 0) {
                Stop-DrsEntry $DrsExit.Session "DIAdem did not open the $layoutName`: $($cause.Substring($marker + $DrsSessionMarker.Length).Trim())"
            }
            Stop-DrsEntry $DrsExit.NotConfirmed (Join-DrsCause "DIAdem did not open the $layoutName" $cause 'See the DIAdem window for details; existing data was not cleared.')
        }
        if ($result -ne 'opened') {
            Stop-DrsEntry $DrsExit.NotConfirmed "DIAdem did not confirm the $layoutName (DrsLaunchResult: $result). See the DIAdem window; existing data was not cleared."
        }
    } finally {
        if ($ownsMutex) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}
