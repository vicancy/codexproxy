#Requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$ConfigPath)

$ErrorActionPreference = 'Stop'
$stateDirectory = Split-Path -Parent $ConfigPath
$stderrPath = Join-Path $stateDirectory 'stderr.log'
try {
    # Task Scheduler terminates PowerShell without reliably terminating its children.
    # Put this process in a kill-on-close Windows job BEFORE launching Node. The job
    # handle belongs only to PowerShell; Windows closes it even on forced termination.
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CodexProxyProcessJob {
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters {
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    private static IntPtr job;
    public static void Attach() {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        var limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))) ||
            !AssignProcessToJobObject(job, GetCurrentProcess())) {
            int error = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new Win32Exception(error);
        }
        // Keep the handle open until Windows terminates this process.
    }
}
'@
    [CodexProxyProcessJob]::Attach()
    $config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
    foreach ($property in $config.Environment.PSObject.Properties) {
        [Environment]::SetEnvironmentVariable($property.Name, [string]$property.Value, 'Process')
    }
    $entryPath = Join-Path $config.ProjectDirectory 'src\index.js'
    # Restart Node here: Task Scheduler's retry setting alone does not reliably
    # restart a successfully launched action when its child subsequently crashes.
    while ($true) {
        $process = Start-Process -FilePath $config.NodePath -ArgumentList ('"{0}"' -f $entryPath) `
            -WorkingDirectory $config.ProjectDirectory -WindowStyle Hidden -Wait -PassThru `
            -RedirectStandardOutput (Join-Path $stateDirectory 'stdout.log') -RedirectStandardError $stderrPath
        Add-Content -LiteralPath $stderrPath -Value "Node exited with code $($process.ExitCode). Restarting in 3 seconds." -Encoding UTF8
        Start-Sleep -Seconds 3
    }
} catch {
    Add-Content -LiteralPath $stderrPath -Value $_.Exception.Message -Encoding UTF8
    exit 1
}
