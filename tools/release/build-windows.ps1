param([Parameter(Mandatory=$true)][string]$Prefix)
$ErrorActionPreference = 'Stop'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
Import-Module "$vs/Common7/Tools/Microsoft.VisualStudio.DevShell.dll"
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'
$vc = (Get-ChildItem "$vs/VC/Tools/MSVC" -Directory | Sort-Object Name -Descending | Select-Object -First 1).FullName
$exports = & "$vc/bin/Hostx64/x64/dumpbin.exe" /nologo /exports "$Prefix/bin/libmpv-2.dll" | ForEach-Object {
    if ($_ -match '^\s*\d+\s+[0-9a-f]+\s+[0-9a-f]+\s+(mpv_\w+)') { $Matches[1] }
}
if ($exports -notcontains 'mpv_create') { throw 'Cannot find libmpv exports' }
@('EXPORTS') + $exports | Set-Content "$Prefix/lib/mpv.def" -Encoding ascii
& "$vc/bin/Hostx64/x64/lib.exe" /nologo "/def:$Prefix/lib/mpv.def" /name:libmpv-2.dll /machine:x64 "/out:$Prefix/lib/mpv.lib"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
$env:RUSTFLAGS = "-Lnative=$Prefix/lib"
cargo build --locked --release --manifest-path apps/tauri/Cargo.toml -p mediamanager-desktop
exit $LASTEXITCODE
