# Test stand-in for DIAdem's automation, dot-sourced by tools/drs-entry.ps1 as <DRS_DIADEM_STUB>/automation.ps1.
# It never contacts DIAdem: it reads stub.json beside it and appends each call to calls.log, with whether the
# launch mutex was held by the entry at that moment.
#
# stub.json: mutexName, instances (none | one | two | other-session | joined), registered (bool), locked (bool), scenario
# (opened | portal | prefixed-portal | exists | unmarked-portal | error | pending | unreadable | read-threw |
# command-refused | command-threw | set-refused | create-threw). portal and exists return diadem/review.vbs's session
# refusals with their [DRS-SESSION] marker; prefixed-portal is the portal refusal as a native DIAdem reports it, after
# its own words about the registered user command; unmarked-portal is an error that only mentions the Data Portal.
# Once the automation is created, none becomes the one DIAdem it started; joined is none until then and two after,
# as when the user opens DIAdem while DIAdem.ToCommand is starting one.

$DrsStubFolder = $env:DRS_DIADEM_STUB
$DrsStub = Get-Content -LiteralPath (Join-Path $DrsStubFolder 'stub.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$DrsLaunchMutexName = [string] $DrsStub.mutexName
$script:DrsStubCreated = $false

function Write-DrsStubCall([string] $Call) {
    [IO.File]::AppendAllText((Join-Path $DrsStubFolder 'calls.log'), "$Call`n")
}

# A mutex owned by the entry's thread is unavailable to any other thread.
function Get-DrsStubMutexState {
    $runspace = [runspacefactory]::CreateRunspace()
    $runspace.ThreadOptions = [Management.Automation.Runspaces.PSThreadOptions]::UseNewThread
    $runspace.Open()
    $shell = [powershell]::Create()
    $shell.Runspace = $runspace
    try {
        $null = $shell.AddScript({
            param($Name)
            $mutex = [Threading.Mutex]::new($false, $Name)
            try {
                if ($mutex.WaitOne(0)) { $mutex.ReleaseMutex(); 'free' } else { 'held' }
            } catch [Threading.AbandonedMutexException] {
                $mutex.ReleaseMutex(); 'abandoned'
            } finally { $mutex.Dispose() }
        }.ToString()).AddArgument($DrsLaunchMutexName)
        return [string] ($shell.Invoke() | Select-Object -First 1)
    } finally {
        $shell.Dispose()
        $runspace.Dispose()
    }
}

function Get-DrsDIAdemInstances {
    Write-DrsStubCall 'instances'
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $mode = [string] $DrsStub.instances
    if ($mode -eq 'joined') { $mode = if ($script:DrsStubCreated) { 'two' } else { 'none' } }
    elseif ($mode -eq 'none' -and $script:DrsStubCreated) { $mode = 'one' }
    switch ($mode) {
        'one' { return [pscustomobject] @{ SessionId = $session } }
        'two' { return @([pscustomobject] @{ SessionId = $session }, [pscustomobject] @{ SessionId = $session }) }
        'other-session' { return [pscustomobject] @{ SessionId = $session + 1 } }
    }
}

function Test-DrsAutomationRegistered {
    Write-DrsStubCall 'registered'
    return [bool] $DrsStub.registered
}

function New-DrsAutomation {
    Write-DrsStubCall "create $(Get-DrsStubMutexState)"
    if ($DrsStub.scenario -eq 'create-threw') { throw 'Stub automation did not start.' }
    $script:DrsStubCreated = $true
    $automation = [pscustomobject] @{
        bInterfaceLocked = [bool] $DrsStub.locked
        bDontCloseApplication = $false
        Scenario = [string] $DrsStub.scenario
        Variables = @{}
    }
    Add-Member -InputObject $automation -MemberType ScriptMethod -Name CmdExecuteSync -Value {
        param([string] $Command)
        Write-DrsStubCall "command $(Get-DrsStubMutexState) keep=$($this.bDontCloseApplication) $Command"
        if ($Command -like '*"DrsLaunchOpen")' -or $Command -like '*"DrsLaunchOpenRequirements")') {
            switch ($this.Scenario) {
                'opened' { $this.Variables['DrsLaunchResult'] = 'opened' }
                'portal' { $this.Variables['DrsLaunchResult'] = 'error: [DRS-SESSION] Data Portal is not empty. Use an empty review session; DRS will not clear your data.' }
                'prefixed-portal' { $this.Variables['DrsLaunchResult'] = 'error: Incorrect instruction or user command. In <review.vbs> (line: 4, column: 25): [DRS-SESSION] Data Portal is not empty. Use an empty review session; DRS will not clear your data.' }
                'exists' { $this.Variables['DrsLaunchResult'] = 'error: [DRS-SESSION] DRS Review already exists. Use its sheet or start a separate review session.' }
                'unmarked-portal' { $this.Variables['DrsLaunchResult'] = 'error: Data Portal export failed.' }
                'error' { $this.Variables['DrsLaunchResult'] = 'error: Stub layout failure.' }
                'command-refused' { return 0 }
                'command-threw' { throw 'Stub command failed.' }
            }
        }
        return 1
    }
    Add-Member -InputObject $automation -MemberType ScriptMethod -Name VariantVarSet -Value {
        param([string] $Name, [string] $Value)
        Write-DrsStubCall "set $(Get-DrsStubMutexState) $Name=$Value"
        if ($this.Scenario -eq 'set-refused') { return 0 }
        $this.Variables[$Name] = $Value
        return 1
    }
    Add-Member -InputObject $automation -MemberType ScriptMethod -Name VariantVarGet -Value {
        param([string] $Name, [ref] $Result)
        Write-DrsStubCall "get $(Get-DrsStubMutexState) $Name"
        if ($this.Scenario -eq 'unreadable') { return 0 }
        if ($this.Scenario -eq 'read-threw') { throw 'Stub result read failed.' }
        $Result.Value = $this.Variables[$Name]
        return 1
    }
    return $automation
}
