'use strict';

// Append \. to directory arguments so a drive root never ends in a backslash
// immediately before the closing quote in a native Windows command line.
const commonTargets = [['*', '%1'], ['Directory', '%1\\.'], ['Directory\\Background', '%V\\.']];
const terminalTargets = [...commonTargets, ['Drive', '%1\\.'], ['DesktopBackground', '%V\\.']];
const REGISTRY_KEYS = [
  ...commonTargets.map(([type, argument]) => ({ key: 'HKCU\\Software\\Classes\\' + type + '\\shell\\Brclio.CopyPath', argument })),
  ...terminalTargets.map(([type, argument]) => ({ key: 'HKCU\\Software\\Classes\\' + type + '\\shell\\Brclio.OpenTerminal', argument, terminal: true })),
];
const RELATIVE_MENU_KEYS = REGISTRY_KEYS.map(({ key }) => "'" + key.slice(5) + "'").join(', ');

// reg.exe emits text in the current Windows code page when redirected. Read
// REG_SZ values directly as Unicode, then write explicit UTF-8 JSON bytes.
// Only the fixed menu locations above are queried; no user text enters code.
const QUERY_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$relativeKeys = @(${RELATIVE_MENU_KEYS})
function Read-String($key, [string]$name) {
  if ($null -eq $key) { return $null }
  if ($key.GetValueNames() -notcontains $name) { return $null }
  if ($key.GetValueKind($name) -ne [Microsoft.Win32.RegistryValueKind]::String) { return $null }
  return $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
}
$hive = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
try {
  $records = @(foreach ($relative in $relativeKeys) {
    $key = $hive.OpenSubKey($relative)
    $commandKey = $null
    try {
      if ($null -ne $key) { $commandKey = $key.OpenSubKey('command') }
      @{ key = 'HKCU\' + $relative; exists = ($null -ne $key); owner = (Read-String $key 'BrclioOwner');
        label = (Read-String $key ''); icon = (Read-String $key 'Icon'); model = (Read-String $key 'MultiSelectModel');
        command = (Read-String $commandKey '') }
    } finally {
      if ($null -ne $commandKey) { $commandKey.Dispose() }
      if ($null -ne $key) { $key.Dispose() }
    }
  })
  $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $records -Depth 4 -Compress))
  $stdout = [Console]::OpenStandardOutput()
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
} finally { $hive.Dispose() }
`;

async function readWindowsEntries(run, powershell) {
  const { stdout } = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(QUERY_SCRIPT, 'utf16le').toString('base64')]);
  if (Buffer.byteLength(stdout) > 256 * 1024) throw new Error('右键菜单注册表内容过大。');
  const entries = JSON.parse(stdout);
  if (!Array.isArray(entries) || entries.length !== REGISTRY_KEYS.length || entries.some((item, index) => !item || item.key !== REGISTRY_KEYS[index].key || typeof item.exists !== 'boolean' ||
    ['owner', 'label', 'icon', 'model', 'command'].some(key => item[key] !== null && typeof item[key] !== 'string'))) {
    throw new Error('无法读取 Windows 右键菜单配置。');
  }
  return entries;
}

// Match the owner, original label and executable again on the open key.
// OpenSubKey cannot recreate entries removed while the client was starting.
async function renameWindowsEntries(run, powershell, entries, owner, previousLabel, label) {
  const script = String.raw`$ErrorActionPreference = 'Stop'
$request = $env:BRCLIO_MENU_RENAME | ConvertFrom-Json
$hive = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
try {
  foreach ($entry in $request.entries) {
    $key = $hive.OpenSubKey($entry.key.Substring(5), $true)
    if ($null -eq $key) { continue }
    try {
      $command = $key.OpenSubKey('command')
      if ($null -eq $command) { continue }
      try {
        if ($key.GetValue('BrclioOwner') -ceq $request.owner -and $key.GetValue('') -ceq $request.previousLabel -and $command.GetValue('') -ceq $entry.command) {
          $key.SetValue('', $request.label, [Microsoft.Win32.RegistryValueKind]::String)
        }
      } finally { $command.Dispose() }
    } finally { $key.Dispose() }
  }
} finally { $hive.Dispose() }`;
  return run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, BRCLIO_MENU_RENAME: JSON.stringify({ entries, owner, previousLabel, label }) },
  });
}

module.exports = { readWindowsEntries, renameWindowsEntries, QUERY_SCRIPT, REGISTRY_KEYS, RELATIVE_MENU_KEYS };
