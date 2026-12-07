# The E7 agent's DIAdem automation child (FC-LAYOUT slice C, #55). src/agent-diadem-driver.mjs starts it once with
#
#   powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File <station>\tools\diadem-agent.ps1
#
# and writes one JSON request per stdin line; it answers each with one JSON line on stdout and ends at end of input.
# It reaches DIAdem only through the approved route of DRS-REQ-018 (tools/drs-entry.ps1): the DIAdem support preflight
# of DRS-REQ-019 (tools/drs-entry.mjs detect), 64-bit PowerShell, DIAdem.ToCommand, and ScriptStart of
# diadem/agent-bridge.vbs, which runs the open review's own user commands. It
# never starts DIAdem (DIAdem.ToCommand would start one): with no DIAdem it answers status "absent". It holds the
# station's launch mutex for each call, so it never runs during a launch. Requests and answers carry only ASCII: text
# as UTF-16 hex, and doubles as their 64 IEEE 754 bits in hex, so every value crosses exactly.
#
#   request: { "op": "<bridge operation>", "tdms": "<hex>", "direction": "...", "x": "<bits>"|null,
#              "number": "<bits>"|null, "text": "<hex>"|null }
#   answer:  { "ok": true, "status": "absent" } | { "ok": true, "status": "run", "out": "...", "x": "<bits>"|null,
#              "x0": "<bits>"|null } | { "ok": false, "code": "<agent error code>", "detail": "..." }
#
# Nothing is written to stderr or to any file; DIAdem is never closed and nothing in it is saved.

try {
    . (Join-Path $PSScriptRoot 'drs-entry.ps1')
} catch {
    exit 1
}

$DrsAgentBridge = Join-Path (Split-Path -Parent $PSScriptRoot) 'diadem\agent-bridge.vbs'
$script:DrsAgentSupported = $false

function Stop-DrsAgent([string] $Code, [string] $Detail) {
    $exception = [InvalidOperationException]::new((Format-DrsLine $Detail))
    $exception.Data['DrsAgentCode'] = $Code
    throw $exception
}

function ConvertFrom-DrsBits($Bits) {
    if ($null -eq $Bits) { return $null }
    if ([string] $Bits -notmatch '^[0-9a-f]{16}$') { Stop-DrsAgent 'diadem-failed' 'A number did not arrive as 16 hex digits.' }
    return [BitConverter]::Int64BitsToDouble([Convert]::ToInt64([string] $Bits, 16))
}

function ConvertTo-DrsBits($Value) {
    if ($null -eq $Value -or $Value -isnot [double]) { return $null }
    return ([BitConverter]::DoubleToInt64Bits($Value)).ToString('x16')
}

function Set-DrsAgentVariable($Automation, [string] $Name, $Value) {
    if ($Automation.VariantVarSet($Name, $Value) -ne 1) { Stop-DrsAgent 'diadem-failed' "DIAdem did not accept $Name." }
}

function Get-DrsAgentVariable($Automation, [string] $Name) {
    $value = $null
    if ($Automation.VariantVarGet($Name, [ref] $value) -ne 1) { Stop-DrsAgent 'diadem-failed' "DIAdem did not return $Name." }
    return $value
}

function Invoke-DrsAgentScript($Automation, [string] $Procedure) {
    if ($Automation.bInterfaceLocked) { Stop-DrsAgent 'diadem-busy' 'DIAdem is busy.' }
    if ($Automation.CmdExecuteSync(('ScriptStart("{0}", "{1}")' -f $DrsAgentBridge, $Procedure)) -ne 1) {
        Stop-DrsAgent 'diadem-failed' "DIAdem refused ScriptStart of $Procedure."
    }
}

function Invoke-DrsAgentCall($Request) {
    if (-not [Environment]::Is64BitProcess) { Stop-DrsAgent 'diadem-unavailable' '32-bit PowerShell cannot reach the 64-bit DIAdem automation.' }
    if (-not (Test-Path -LiteralPath $DrsAgentBridge -PathType Leaf)) { Stop-DrsAgent 'diadem-failed' 'diadem/agent-bridge.vbs is missing.' }
    # The support preflight of tools/open-review.ps1 (DRS-REQ-019): a release diadem-support.json does not list for
    # 64-bit, or none registered, is refused before any DIAdem contact. Its success holds for this child's life.
    if (-not $script:DrsAgentSupported) {
        try {
            $null = Invoke-DrsNode @{ action = 'detect' }
        } catch {
            $failure = Get-DrsFailure $_.Exception
            $code = if ($null -ne $failure -and [int] $failure.Data['DrsExitCode'] -in $DrsExit.Unsupported, $DrsExit.Unregistered) { 'diadem-unavailable' } else { 'diadem-failed' }
            Stop-DrsAgent $code $_.Exception.Message
        }
        $script:DrsAgentSupported = $true
    }
    if (-not (Test-DrsAutomationRegistered)) { Stop-DrsAgent 'diadem-unavailable' 'DIAdem.ToCommand is not registered.' }
    $mutex = [Threading.Mutex]::new($false, $DrsLaunchMutexName)
    $owns = $false
    try {
        try { $owns = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] {
            # As tools/drs-entry.ps1: a launch or agent call stopped mid-command abandoned the mutex, and DIAdem may still
            # run it. Windows reports this only while another handle keeps the mutex alive, so it is a secondary check;
            # the driver's own state after diadem-timeout is what guarantees the refusal. This wait acquired the mutex
            # and the finally releases it, so only this call is refused.
            $owns = $true
            Stop-DrsAgent 'diadem-busy' 'A previous DRS launch or agent call stopped unexpectedly. Inspect DIAdem before retrying; no command was sent.'
        }
        if (-not $owns) { Stop-DrsAgent 'diadem-busy' 'A DRS launch is in progress.' }
        # DIAdem.ToCommand starts a DIAdem when none runs, so it is created only for the one DIAdem of this session.
        $instances = @(Get-DrsDIAdemInstances)
        if ($instances.Count -eq 0) { return @{ ok = $true; status = 'absent' } }
        if ($instances.Count -gt 1 -or $instances[0].SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) {
            Stop-DrsAgent 'diadem-busy' 'Not exactly one DIAdem in this Windows session.'
        }
        $diadem = $null
        try {
            try { $diadem = New-DrsAutomation } catch { Stop-DrsAgent 'diadem-failed' $_.Exception.GetBaseException().Message }
            $diadem.bDontCloseApplication = $true
            Invoke-DrsAgentScript $diadem 'DrsAgentInit'
            $x = ConvertFrom-DrsBits $Request.x
            $number = ConvertFrom-DrsBits $Request.number
            Set-DrsAgentVariable $diadem 'DrsAgentOp' ([string] $Request.op)
            Set-DrsAgentVariable $diadem 'DrsAgentTdms' ([string] $Request.tdms)
            Set-DrsAgentVariable $diadem 'DrsAgentDirection' ([string] $Request.direction)
            Set-DrsAgentVariable $diadem 'DrsAgentX' $(if ($null -eq $x) { [double] 0 } else { [double] $x })
            Set-DrsAgentVariable $diadem 'DrsAgentNumber' $(if ($null -eq $number) { [double] 0 } else { [double] $number })
            Set-DrsAgentVariable $diadem 'DrsAgentHasNumber' $(if ($null -eq $number) { '0' } else { '1' })
            Set-DrsAgentVariable $diadem 'DrsAgentText' $(if ($null -eq $Request.text) { '' } else { [string] $Request.text })
            Set-DrsAgentVariable $diadem 'DrsAgentHasText' $(if ($null -eq $Request.text) { '0' } else { '1' })
            Set-DrsAgentVariable $diadem 'DrsAgentOut' 'pending'
            Invoke-DrsAgentScript $diadem 'DrsAgentRun'
            $out = [string] (Get-DrsAgentVariable $diadem 'DrsAgentOut')
            $after = Get-DrsAgentVariable $diadem 'DrsAgentOutX'
            $before = Get-DrsAgentVariable $diadem 'DrsAgentOutX0'
        } catch {
            if ($_.Exception.Data.Contains('DrsAgentCode')) { throw }
            Stop-DrsAgent 'diadem-failed' $_.Exception.GetBaseException().Message
        } finally {
            if ($null -ne $diadem -and [Runtime.InteropServices.Marshal]::IsComObject($diadem)) {
                [void][Runtime.InteropServices.Marshal]::ReleaseComObject($diadem)
            }
        }
        if ($out -eq 'pending') { Stop-DrsAgent 'diadem-failed' 'DIAdem did not run the agent bridge.' }
        return @{ ok = $true; status = 'run'; out = $out; x = (ConvertTo-DrsBits $after); x0 = (ConvertTo-DrsBits $before) }
    } finally {
        if ($owns) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
    }
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ($line.Trim() -eq '') { continue }
    try {
        $request = $line | ConvertFrom-Json
        $answer = Invoke-DrsAgentCall $request
    } catch {
        $code = if ($_.Exception.Data.Contains('DrsAgentCode')) { [string] $_.Exception.Data['DrsAgentCode'] } else { 'diadem-failed' }
        $answer = @{ ok = $false; code = $code; detail = (Format-DrsLine $_.Exception.Message) }
    }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $answer -Compress))
    [Console]::Out.Flush()
}
exit 0
