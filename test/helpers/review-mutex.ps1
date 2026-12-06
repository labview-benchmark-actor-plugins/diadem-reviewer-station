# Test helper for test/helpers/open-review.mjs: keeps the named launch mutex in a given state until a line arrives
# on stdin. held: this process owns it. abandoned: a thread that has ended owned it. anchor: it only exists.
param([string] $Name, [string] $Mode)
$ErrorActionPreference = 'Stop'
$anchor = [Threading.Mutex]::new($false, $Name)
try {
    switch ($Mode) {
        'held' { if (-not $anchor.WaitOne(0)) { throw "The test mutex $Name is already owned." } }
        'abandoned' {
            Add-Type -TypeDefinition @'
using System.Threading;
public static class DrsTestMutex {
    public static bool Abandon(string name) {
        bool owned = false;
        var worker = new Thread(() => { owned = new Mutex(false, name).WaitOne(0); });
        worker.Start();
        worker.Join();
        return owned;
    }
}
'@
            if (-not [DrsTestMutex]::Abandon($Name)) { throw "The test mutex $Name is already owned." }
        }
        'anchor' { }
        default { throw "Unknown mode $Mode." }
    }
    [Console]::Out.WriteLine('ready')
    $null = [Console]::In.ReadLine()
    if ($Mode -eq 'held') { $anchor.ReleaseMutex() }
} finally {
    $anchor.Dispose()
}
