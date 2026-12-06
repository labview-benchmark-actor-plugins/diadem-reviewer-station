$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding

try {
    $classes = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::ClassesRoot, [Microsoft.Win32.RegistryView]::Registry64)
    try {
        $progId = $classes.OpenSubKey('DIAdem.ToCommand\CLSID')
        if ($null -eq $progId) { Write-Output 'null'; exit 0 }
        try { $clsid = $progId.GetValue('') } finally { $progId.Dispose() }
        if ($clsid -notmatch '^\{[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\}$') {
            throw [IO.InvalidDataException]::new('DIAdem has an invalid class registration.')
        }
        $server = $classes.OpenSubKey("CLSID\$clsid\LocalServer32")
        if ($null -eq $server) { Write-Output 'null'; exit 0 }
        try { $executable = $server.GetValue('') } finally { $server.Dispose() }
    } finally { $classes.Dispose() }

    if ($executable -isnot [string]) {
        throw [IO.InvalidDataException]::new('DIAdem has no executable in its registration.')
    }
    if ($executable.StartsWith('"') -and $executable.EndsWith('"')) {
        $executable = $executable.Substring(1, $executable.Length - 2)
    }
    if ($executable -notmatch '^[A-Za-z]:\\[^"\r\n]*\.exe$') {
        throw [IO.InvalidDataException]::new('DIAdem has an unsupported executable registration.')
    }
    $stream = [IO.File]::OpenRead($executable)
    try {
        $reader = [IO.BinaryReader]::new($stream)
        try {
            if ($reader.ReadUInt16() -ne 0x5a4d) {
                throw [IO.InvalidDataException]::new('The registered DIAdem file is not a Windows executable.')
            }
            $stream.Position = 0x3c
            $offset = $reader.ReadUInt32()
            if ($offset -gt $stream.Length - 6) {
                throw [IO.InvalidDataException]::new('The registered DIAdem executable has an invalid header.')
            }
            $stream.Position = $offset
            if ($reader.ReadUInt32() -ne 0x4550) {
                throw [IO.InvalidDataException]::new('The registered DIAdem executable has no PE header.')
            }
            $machine = $reader.ReadUInt16()
        } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
    $bitness = if ($machine -eq 0x8664) { 64 } elseif ($machine -eq 0x14c) { 32 } else { 0 }
    $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($executable)
    @{
        executable = $executable
        productVersion = $version.ProductVersion
        bitness = $bitness
    } | ConvertTo-Json -Compress
} catch [IO.IOException], [IO.InvalidDataException], [UnauthorizedAccessException], [Security.SecurityException], [ArgumentException], [ComponentModel.Win32Exception] {
    $cause = $_.Exception.Message -replace '[\r\n]+', ' '
    [Console]::Error.WriteLine("Cannot read DIAdem registration metadata: $cause Repair the 64-bit DIAdem installation and retry.")
    exit 1
}
