#Requires -Version 5.1
<#
.SYNOPSIS
Installs Codex Proxy as a background task at Windows sign-in for the current user.
.EXAMPLE
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows-startup.ps1
.EXAMPLE
.\scripts\install-windows-startup.ps1 -Provider azure -AzureEndpoint https://YOUR_RESOURCE.openai.azure.com/openai/v1
.EXAMPLE
.\scripts\install-windows-startup.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [ValidateSet('github-copilot', 'azure')]
    [string]$Provider = 'github-copilot',
    [ValidateSet('individual', 'business', 'enterprise')]
    [string]$AccountType = 'individual',
    [string]$AzureEndpoint,
    [ValidateRange(1, 65535)]
    [int]$Port = 17777,
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$')]
    [string]$TaskName = 'CodexProxy',
    [switch]$NoStart,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this script in Windows PowerShell, not WSL.' }

$projectDirectory = Split-Path -Parent $PSScriptRoot
$stateDirectory = Join-Path $env:LOCALAPPDATA "codexproxy\$TaskName"
$configPath = Join-Path $stateDirectory 'config.json'
$runnerPath = Join-Path $PSScriptRoot 'run-windows-proxy.ps1'
$taskDescription = 'Codex Proxy: managed by install-windows-startup.ps1'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$userSid = $identity.User.Value
$existingTask = Get-ScheduledTask -TaskName $TaskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existingTask) {
    $owner = $existingTask.Principal.UserId
    if ($owner -notmatch '^S-1-') {
        $owner = ([Security.Principal.NTAccount]$owner).Translate([Security.Principal.SecurityIdentifier]).Value
    }
    if ($owner -ne $userSid) {
        throw "Task '$TaskName' belongs to another user. Choose a different -TaskName."
    }
    if ($existingTask.Description -ne $taskDescription) {
        throw "Task '$TaskName' was not created by this installer. Choose a different -TaskName."
    }
}

if ($Uninstall) {
    if ($existingTask) {
        Stop-ScheduledTask -TaskName $TaskName -TaskPath '\'
        Unregister-ScheduledTask -TaskName $TaskName -TaskPath '\' -Confirm:$false
    }
    Write-Host "Removed startup task '$TaskName'. Configuration, logs and login credentials were kept."
    exit 0
}

if (-not (Test-Path -LiteralPath $runnerPath -PathType Leaf)) {
    throw 'Missing run-windows-proxy.ps1. Copy both Windows scripts into the project scripts directory.'
}
$nodePath = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$nodeVersion = & $nodePath --version
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) {
    throw 'Install Windows Node.js 22 or newer (24 recommended), then reopen PowerShell.'
}
$npmPath = (Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source

# Keep user-edited settings when reinstalling. Explicit command-line options override them.
$environment = [ordered]@{
    LISTEN_HOST = '127.0.0.1'
    LISTEN_PORT = '17777'
    UPSTREAM_PROVIDER = 'github-copilot'
    COPILOT_TRANSPORT = 'direct'
    COPILOT_ACCOUNT_TYPE = 'individual'
    COPILOT_TOKEN_FILE = (Join-Path $env:USERPROFILE '.local\share\codexproxy\github_token')
}
if (Test-Path -LiteralPath $configPath) {
    $previous = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    foreach ($property in $previous.Environment.PSObject.Properties) {
        $environment[$property.Name] = [string]$property.Value
    }
}
if ($PSBoundParameters.ContainsKey('Provider')) { $environment.UPSTREAM_PROVIDER = $Provider }
if ($PSBoundParameters.ContainsKey('AccountType')) { $environment.COPILOT_ACCOUNT_TYPE = $AccountType }
if ($PSBoundParameters.ContainsKey('Port')) { $environment.LISTEN_PORT = [string]$Port }
if ($PSBoundParameters.ContainsKey('AzureEndpoint')) { $environment.UPSTREAM_AOAI_BASE_URL = $AzureEndpoint }
if ($environment.UPSTREAM_PROVIDER -eq 'azure') {
    $endpoint = $null
    if (-not [Uri]::TryCreate([string]$environment.UPSTREAM_AOAI_BASE_URL, [UriKind]::Absolute, [ref]$endpoint) -or
        $endpoint.Scheme -notin @('http', 'https') -or $endpoint.AbsolutePath.TrimEnd('/') -ne '/openai/v1') {
        throw 'Azure requires -AzureEndpoint https://YOUR_RESOURCE.openai.azure.com/openai/v1. Run az login as this Windows user first.'
    }
}

if ($existingTask) {
    Stop-ScheduledTask -TaskName $TaskName -TaskPath '\'
    Start-Sleep -Seconds 1
}
$listener = Get-NetTCPConnection -LocalPort ([int]$environment.LISTEN_PORT) -State Listen -ErrorAction SilentlyContinue
if ($listener) {
    throw "Port $($environment.LISTEN_PORT) is already in use. Stop that proxy first, or choose another -Port and update Codex's base_url."
}

Push-Location -LiteralPath $projectDirectory
try {
    Write-Host 'Installing dependencies...'
    & $npmPath ci --omit=dev
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed; no new startup task was installed.' }
    if ($environment.UPSTREAM_PROVIDER -eq 'github-copilot' -and
        $environment.COPILOT_TRANSPORT -eq 'direct' -and
        -not (Test-Path -LiteralPath $environment.COPILOT_TOKEN_FILE)) {
        Write-Host 'Sign in to GitHub Copilot using the instructions below.'
        $previousTokenFile = $env:COPILOT_TOKEN_FILE
        try {
            $env:COPILOT_TOKEN_FILE = $environment.COPILOT_TOKEN_FILE
            & $nodePath (Join-Path $projectDirectory 'scripts\copilot-login.mjs')
            if ($LASTEXITCODE -ne 0) { throw 'Copilot login failed; no new startup task was installed.' }
        } finally {
            $env:COPILOT_TOKEN_FILE = $previousTokenFile
        }
    }
} finally {
    Pop-Location
}

New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
[ordered]@{
    ProjectDirectory = $projectDirectory
    NodePath = $nodePath
    Environment = $environment
} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $configPath -Encoding UTF8

$powershellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -ConfigPath "{1}"' -f $runnerPath, $configPath
$action = New-ScheduledTaskAction -Execute $powershellPath -Argument $arguments -WorkingDirectory $projectDirectory
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userSid
$principal = New-ScheduledTaskPrincipal -UserId $userSid -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $TaskName -TaskPath '\' -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Description $taskDescription -Force | Out-Null

Write-Host "Installed '$TaskName' for $($identity.Name). It starts in the background at Windows sign-in."
Write-Host "Configuration: $configPath"
Write-Host "Logs: $stateDirectory\stdout.log and stderr.log (replaced on each start)"
if (-not $NoStart) {
    Start-ScheduledTask -TaskName $TaskName -TaskPath '\'
    $started = $false
    for ($attempt = 0; $attempt -lt 15; $attempt++) {
        Start-Sleep -Seconds 1
        try {
            $health = Invoke-RestMethod -Uri "http://127.0.0.1:$($environment.LISTEN_PORT)/healthz" -TimeoutSec 1 -UseBasicParsing
            if ($health.ok -and (Get-ScheduledTask -TaskName $TaskName -TaskPath '\').State -eq 'Running') {
                $started = $true
                break
            }
        } catch { }
    }
    if (-not $started) { throw "The task was installed, but the proxy did not start. Check $stateDirectory\stderr.log and the task status." }
    Write-Host "Proxy is listening. Check upstream login separately: curl.exe --fail-with-body http://127.0.0.1:$($environment.LISTEN_PORT)/readyz"
}
