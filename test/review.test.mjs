import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readTdms } from './helpers/tdms-read.mjs';

test('the host-free fixture has images and trace labels for the T-015 selection regressions', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-test-'));
  try {
    const cli = fileURLToPath(new URL('../tools/prepare-review.mjs', import.meta.url));
    const file = execFileSync(process.execPath, [cli], {
      encoding: 'utf8', env: { ...process.env, TMPDIR: parent, TEMP: parent, TMP: parent },
    }).trim();
    assert.equal(basename(file), 'run.tdms');
    const { properties, groups } = readTdms(await readFile(file));
    assert.equal(properties.drs_schema, 'diadem-reviewer-station/run@1');
    assert.deepEqual([...groups.keys()].sort(), ['DettEvents', 'Frames', 'Gpu', 'Markers', 'Resources', 'Uniform', 'VisaCalls']);
    const values = (group, col) => groups.get(group).channels.get(col).values;
    for (const [g, c] of [['DettEvents', 'VI'], ['VisaCalls', 'Call'], ['Markers', 'Label']]) {
      const labels = values(g, c);
      assert.ok(labels.length && labels.every(label => label.length > 0), `${g}/${c}`);
    }
    const written = values('Frames', 'Written');
    const images = values('Frames', 'Image');
    assert.equal(written.length, 24);
    for (const [i, name] of images.entries()) {
      if (i === 6) {
        assert.equal(written[i], 0);
        assert.equal(name, '');
      } else {
        assert.equal(written[i], 1);
        const png = await readFile(join(properties.lba_run_dir, name));
        assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      }
    }
    if (process.platform === 'win32') {
      const script = fileURLToPath(new URL('./review-cursor.wsf', import.meta.url));
      const shown = values('Frames', 'ShownRow');
      const rows = values('Frames', 'Time_s').map((s, i) => `${Math.round(s * 1e9)}\t${shown[i]}`);
      const output = execFileSync('cscript.exe', ['//nologo', script, '/stdin'], {
        input: rows.join('\r\n'), encoding: 'utf8',
      });
      assert.match(output, /all 5 operator positions match/);
      assert.match(output, /100,000-packet gap uses \d+ time reads and 1 indexed read/);
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('the launcher refuses missing or blank input before generation or DIAdem contact', { skip: process.platform !== 'win32' }, async (t) => {
  const launcher = fileURLToPath(new URL('../tools/open-review.ps1', import.meta.url)).replaceAll("'", "''");
  for (const args of ['', '-UseOpenDIAdem', "-Tdms '  '"]) {
    await t.test(args || 'no arguments', () => {
      const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
        function New-Object { throw 'Unexpected object creation in input-refusal test.' }
        function node { throw 'Unexpected fixture generation in input-refusal test.' }
        & '${launcher}' ${args}
      `], { encoding: 'utf8', timeout: 15_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Supply -Tdms with a trusted local run\.tdms/);
      assert.doesNotMatch(result.stdout, /DRS Review opened/);
    });
  }
});

test('a refused or failed open leaves the Data Portal and VIEW as they were', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('./review-open.wsf', import.meta.url));
  const output = execFileSync('cscript.exe', ['//nologo', script], { encoding: 'utf8' });
  assert.match(output, /a refused run never loads; a failed open leaves the portal and VIEW as they were/);
});

test('the Windows launch transaction confirms only opened and releases on success or failure', { skip: process.platform !== 'win32' }, async () => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-launch-lock-'));
  try {
    const name = `Local\\DRS.ReviewLaunch.test-${basename(parent)}`;
    const source = await readFile(new URL('../tools/open-review.ps1', import.meta.url), 'utf8');
    await mkdir(join(parent, 'tools'));
    await mkdir(join(parent, 'diadem'));
    // Substitute OS discovery/activation dependencies, not command execution or cleanup.
    const isolated = source.replace('Local\\DRS.ReviewLaunch', name)
      .replace("GetProcessesByName('DIAdem')", `GetProcessesByName('${basename(parent)}')`)
      .replace("GetTypeFromProgID('DIAdem.ToCommand')", "GetTypeFromProgID('Scripting.Dictionary')");
    await writeFile(join(parent, 'tools', 'open-review.ps1'), isolated);
    await writeFile(join(parent, 'diadem', 'launch.vbs'), '');
    await writeFile(join(parent, 'run.tdms'), 'host-free launch guard fixture');
    const quote = value => value.replaceAll("'", "''");
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $global:fakeReview = $null
      $expectedTdms = (Get-Item -LiteralPath '${quote(join(parent, 'run.tdms'))}').FullName
      function New-Object([string] $ComObject) {
        if ($ComObject -ne 'DIAdem.ToCommand' -or $null -eq $global:fakeReview) {
          throw 'Unexpected DIAdem contact in host-free test.'
        }
        Assert-Held
        return ,$global:fakeReview
      }
      Add-Type @'
using System;
using System.Threading;
public sealed class ReviewMutexOwner : IDisposable {
  public string State;
  private readonly ManualResetEvent ready = new ManualResetEvent(false);
  private readonly ManualResetEvent release = new ManualResetEvent(false);
  private readonly Thread worker;
  public ReviewMutexOwner(string name, bool abandon) {
    worker = new Thread(() => {
      try {
        using (var mutex = new Mutex(false, name)) {
          bool owns = false;
          try {
            try { owns = mutex.WaitOne(0); State = owns ? "held" : "busy"; }
            catch (AbandonedMutexException) { owns = true; State = "abandoned"; }
            ready.Set();
            release.WaitOne();
          } finally { if (owns && !abandon) mutex.ReleaseMutex(); }
        }
      } catch (Exception error) { State = "error: " + error.GetType().Name; ready.Set(); }
    });
    worker.Start();
    if (!ready.WaitOne(5000)) throw new TimeoutException("Mutex owner did not become ready.");
  }
  public void Dispose() {
    release.Set(); worker.Join(); ready.Dispose(); release.Dispose();
  }
}
'@
      function Invoke-RefusedReview([string] $expected) {
        $failure = $null
        try { & '${quote(join(parent, 'tools', 'open-review.ps1'))}' -Tdms '${quote(join(parent, 'run.tdms'))}' -UseOpenDIAdem }
        catch { $failure = $_.Exception.Message }
        if ($null -eq $failure -or $failure -notmatch $expected) { throw "Unexpected launch outcome: $failure" }
      }
      function Assert-Released {
        $probe = [ReviewMutexOwner]::new('${quote(name)}', $false)
        try {
          if ($probe.State -ne 'held') { throw "Launcher did not release the mutex: $($probe.State)" }
        } finally { $probe.Dispose() }
      }
      function Assert-Held {
        $probe = [ReviewMutexOwner]::new('${quote(name)}', $false)
        try {
          if ($probe.State -ne 'busy') { throw "Launch transaction is not locked: $($probe.State)" }
        } finally { $probe.Dispose() }
      }
      $anchor = [Threading.Mutex]::new($false, '${quote(name)}')
      try {
        $owner = [ReviewMutexOwner]::new('${quote(name)}', $false)
        try {
          if ($owner.State -ne 'held') { throw "Test owner did not acquire the mutex: $($owner.State)" }
          Invoke-RefusedReview 'Another DRS review launch is in progress'
        } finally { $owner.Dispose() }
        Assert-Released
        $owner = [ReviewMutexOwner]::new('${quote(name)}', $true)
        try {
          if ($owner.State -ne 'held') { throw "Test owner did not acquire the mutex: $($owner.State)" }
        } finally { $owner.Dispose() }
        Invoke-RefusedReview 'previous DRS launch stopped unexpectedly'
        Assert-Released
        Invoke-RefusedReview 'DIAdem'
        Assert-Released
        foreach ($scenario in @(
          @{ Name = 'opened'; Error = $null },
          @{ Name = 'error'; Error = 'did not open the review: fixture failure' },
          @{ Name = 'pending'; Error = 'did not confirm the review.*pending' },
          @{ Name = 'unreadable'; Error = 'did not confirm the review.*unreadable' },
          @{ Name = 'read-threw'; Error = 'Fixture result read failed' },
          @{ Name = 'command-refused'; Error = 'DIAdem refused the review command' },
          @{ Name = 'command-threw'; Error = 'Fixture command execution failed' }
        )) {
          $state = @{ Scenario = $scenario.Name; Commands = [Collections.Generic.List[string]]::new(); Variables = @{} }
          $fake = Microsoft.PowerShell.Utility\\New-Object -ComObject Scripting.Dictionary
          Add-Member -InputObject $fake -MemberType NoteProperty -Name TestState -Value $state
          Add-Member -InputObject $fake -MemberType NoteProperty -Name bInterfaceLocked -Value $false
          Add-Member -InputObject $fake -MemberType NoteProperty -Name bDontCloseApplication -Value $false
          Add-Member -InputObject $fake -MemberType ScriptMethod -Name CmdExecuteSync -Value {
            param([string] $command)
            Assert-Held
            if (-not $this.bDontCloseApplication) { throw 'Launcher did not preserve the application.' }
            $current = $this.TestState
            $current.Commands.Add($command)
            if ($command -like '*DrsLaunchOpen*') {
              switch ($current.Scenario) {
                'opened' { $current.Variables.DrsLaunchResult = 'opened' }
                'error' { $current.Variables.DrsLaunchResult = 'error: fixture failure' }
                'command-refused' { return 0 }
                'command-threw' { throw 'Fixture command execution failed.' }
              }
            }
            return 1
          }
          Add-Member -InputObject $fake -MemberType ScriptMethod -Name VariantVarSet -Value {
            param([string] $name, [string] $value)
            Assert-Held
            $this.TestState.Variables[$name] = $value
            return 1
          }
          Add-Member -InputObject $fake -MemberType ScriptMethod -Name VariantVarGet -Value {
            param([string] $name, [ref] $result)
            Assert-Held
            if ($this.TestState.Scenario -eq 'unreadable') { return 0 }
            if ($this.TestState.Scenario -eq 'read-threw') { throw 'Fixture result read failed.' }
            $result.Value = $this.TestState.Variables[$name]
            return 1
          }
          $global:fakeReview = $fake
          $failure = $null
          $output = @()
          try {
            $output = @(& '${quote(join(parent, 'tools', 'open-review.ps1'))}' -Tdms '${quote(join(parent, 'run.tdms'))}' -UseOpenDIAdem)
          } catch { $failure = $_.Exception.Message }
          Assert-Released
          if ($null -eq $scenario.Error) {
            if ($null -ne $failure) { throw "Opened stand-in failed: $failure" }
            if ($output.Count -ne 1 -or $output[0] -notmatch '^DRS Review opened[.]') {
              throw "Opened stand-in did not emit exactly one success line: $output"
            }
            if ($state.Commands.Count -ne 2 -or $state.Commands[0] -notlike '*DrsLaunchInit*' -or
                $state.Commands[1] -notlike '*DrsLaunchOpen*' -or
                $state.Variables.DrsLaunchTdms -ne $expectedTdms) {
              throw "Unexpected launch handshake: $($state.Commands -join '; '); TDMS: $($state.Variables.DrsLaunchTdms)"
            }
          } else {
            if ($null -eq $failure -or $failure -notmatch $scenario.Error) {
              throw "Unexpected $($scenario.Name) outcome: $failure"
            }
            if ($output -match 'DRS Review opened') { throw "False success for $($scenario.Name)." }
          }
          $global:fakeReview = $null
        }
        Write-Output 'Launch contention, abandonment, opened-only confirmation and failure cleanup: PASS (no DIAdem).'
      } finally { $anchor.Dispose() }
    `], { encoding: 'utf8', timeout: 25_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /failure cleanup: PASS \(no DIAdem\)/);
    assert.doesNotMatch(result.stdout, /DRS Review opened/);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
