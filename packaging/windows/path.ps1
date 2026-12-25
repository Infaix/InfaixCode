# Adds a folder to your own PATH, or takes it out. The installer itself cuts long texts off at 1024 characters, which
# would destroy a long PATH. This keeps the rest of it exactly as it is, also parts such as %USERPROFILE%.
param([Parameter(Mandatory)][ValidateSet('add', 'remove')][string]$Action, [Parameter(Mandatory)][string]$Folder, [string]$Key = 'Environment')
$ErrorActionPreference = 'Stop'
$reg = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($Key)
try {
  $old = [string]$reg.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $parts = @($old -split ';' | Where-Object { $_ -ne '' -and $_.TrimEnd('\') -ne $Folder.TrimEnd('\') })
  if ($Action -eq 'add') { $parts += $Folder }
  $new = $parts -join ';'
  if ($new -ne $old) { $reg.SetValue('Path', $new, [Microsoft.Win32.RegistryValueKind]::ExpandString) }
} finally {
  $reg.Close()
}
