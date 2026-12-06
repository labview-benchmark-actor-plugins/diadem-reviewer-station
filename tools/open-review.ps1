[CmdletBinding()]
param(
    [string] $Tdms,
    [switch] $UseOpenDIAdem
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Tdms)) {
    throw 'Supply -Tdms with a trusted local run.tdms produced by drs-convert. No data was generated and DIAdem was not contacted.'
}

function Assert-ReviewSession {
    # Multiple TOCommand objects need not mean multiple DIAdem instances.
    $instances = [System.Diagnostics.Process]::GetProcessesByName('DIAdem')
    if ($instances.Count -gt 0 -and -not $UseOpenDIAdem) {
        throw 'DIAdem is already open. No review command was sent. Use -UseOpenDIAdem only in an idle review session with an empty Data Portal.'
    }
    if ($instances.Count -gt 1 -or ($instances.Count -eq 1 -and
        $instances[0].SessionId -ne [System.Diagnostics.Process]::GetCurrentProcess().SessionId)) {
        throw 'Cannot identify a single DIAdem instance in this Windows session. Defer until only the intended review session is open.'
    }
}
$file = Get-Item -LiteralPath $Tdms
if ($file.PSIsContainer -or $file.Name -ne 'run.tdms' -or $file.FullName -notmatch '^[A-Za-z]:\\') {
    throw 'Select a trusted local station run.tdms, not the original LBA capture.'
}
$launch = (Get-Item -LiteralPath (Join-Path $PSScriptRoot '..\diadem\launch.vbs')).FullName

function Invoke-ReviewCommand([string] $command) {
    if ($diadem.bInterfaceLocked) { throw 'DIAdem is busy. Finish the current operation and retry.' }
    if ($diadem.CmdExecuteSync($command) -ne 1) {
        throw 'DIAdem refused the review command. See the DIAdem window for the cause; existing data was not cleared.'
    }
}

function Set-ReviewVariable([string] $name, [string] $value) {
    if ($diadem.VariantVarSet($name, $value) -ne 1) { throw "DIAdem did not accept $name. No review was opened." }
}

$mutex = [System.Threading.Mutex]::new($false, 'Local\DRS.ReviewLaunch')
$ownsMutex = $false
try {
    try {
        $ownsMutex = $mutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        $ownsMutex = $true
        throw 'A previous DRS launch stopped unexpectedly. Inspect DIAdem before retrying; no review command was sent.'
    }
    if (-not $ownsMutex) {
        throw 'Another DRS review launch is in progress in this Windows session. Wait for it to finish; no review command was sent.'
    }
    Assert-ReviewSession
    if (-not [type]::GetTypeFromProgID('DIAdem.ToCommand')) {
        throw 'DIAdem.ToCommand is not registered. Check the DIAdem installation and run 64-bit PowerShell.'
    }
    $diadem = New-Object -ComObject DIAdem.ToCommand
    try {
        $diadem.bDontCloseApplication = $true
        # CmdExecuteSync runs DIAdem commands only: a user command such as DrsOpenReview is
        # "Undefined command" there, and the call can still return 1 once that error is dismissed.
        # Windows file names cannot contain the double quote used for its string arguments.
        Invoke-ReviewCommand ('ScriptStart("{0}", "DrsLaunchInit")' -f $launch)
        Set-ReviewVariable 'DrsLaunchTdms' $file.FullName
        Set-ReviewVariable 'DrsLaunchResult' 'pending'
        Invoke-ReviewCommand ('ScriptStart("{0}", "DrsLaunchOpen")' -f $launch)
        $result = $null
        if ($diadem.VariantVarGet('DrsLaunchResult', [ref] $result) -ne 1) { $result = 'unreadable' }
    } finally {
        [void][Runtime.InteropServices.Marshal]::ReleaseComObject($diadem)
    }
    if ($result -like 'error: *') {
        throw ('DIAdem did not open the review: {0}' -f $result.Substring(7))
    }
    if ($result -ne 'opened') {
        throw "DIAdem did not confirm the review (DrsLaunchResult: $result). See the DIAdem window; existing data was not cleared."
    }
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
Write-Output 'DRS Review opened. Move the VIEW crosshair; use DrsTimeCursorSteps for the 100-step measurement.'
