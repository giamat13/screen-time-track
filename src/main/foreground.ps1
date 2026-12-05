# Persistent foreground-window watcher.
# Emits one compact JSON line per poll: { pid, name, desc, title, t }
# Usage: powershell -NoProfile -File foreground.ps1 <intervalSeconds>
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class Fg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll", SetLastError=true)] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
}

// Low-level keyboard/mouse hooks on a background thread with its own message
// loop. Windows flags synthesized input (SendInput, used by Chrome Remote
// Desktop, AnyDesk, TeamViewer...) as INJECTED, so we can tell a real hand on
// the physical keyboard/mouse from someone driving the PC remotely.
public static class PhysInput {
  public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int idHook, HookProc fn, IntPtr hMod, uint threadId);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int n, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint min, uint max);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
  static HookProc kb = KbProc, ms = MsProc; // keep delegates alive for the GC
  public static long LastPhysical = DateTime.UtcNow.Ticks; // assume present at start
  public static long LastInjected = 0;
  public static bool Ok = false;
  public static void Start() {
    var t = new System.Threading.Thread(Run);
    t.IsBackground = true;
    t.Start();
  }
  static void Run() {
    IntPtr mod = GetModuleHandle(null);
    IntPtr a = SetWindowsHookEx(13, kb, mod, 0); // WH_KEYBOARD_LL
    IntPtr b = SetWindowsHookEx(14, ms, mod, 0); // WH_MOUSE_LL
    Ok = a != IntPtr.Zero && b != IntPtr.Zero;
    MSG m;
    while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
  }
  static void Mark(bool injected) {
    if (injected) LastInjected = DateTime.UtcNow.Ticks; else LastPhysical = DateTime.UtcNow.Ticks;
  }
  // KBDLLHOOKSTRUCT.flags @8: LLKHF_INJECTED 0x10 | LLKHF_LOWER_IL_INJECTED 0x02
  static IntPtr KbProc(int n, IntPtr w, IntPtr l) {
    if (n >= 0) Mark((Marshal.ReadInt32(l, 8) & 0x12) != 0);
    return CallNextHookEx(IntPtr.Zero, n, w, l);
  }
  // MSLLHOOKSTRUCT.flags @12: LLMHF_INJECTED 0x01 | LLMHF_LOWER_IL_INJECTED 0x02
  static IntPtr MsProc(int n, IntPtr w, IntPtr l) {
    if (n >= 0) Mark((Marshal.ReadInt32(l, 12) & 0x03) != 0);
    return CallNextHookEx(IntPtr.Zero, n, w, l);
  }
}
"@
[PhysInput]::Start()

$interval = 2.0
if ($args.Count -ge 1) {
  try { $interval = [double]$args[0] } catch { $interval = 2.0 }
}
if ($interval -lt 1) { $interval = 1 }

# Known call/meeting apps we bother checking mic-in-use for (registry lookup
# below is cheap but pointless for apps that never touch the mic).
$CallApps = @('zoom', 'discord', 'whatsapp', 'teams', 'ms-teams', 'slack')

# Windows records per-app mic access under the modern privacy ConsentStore.
# Win32 apps land under ...\microphone\NonPackaged\<exe path, ':' stripped,
# '\' -> '#'>. LastUsedTimeStop == 0 means the app is using the mic right now
# (a real stop time means it already released it). Apps that never triggered
# the privacy consent flow simply have no key — treated as "not in use".
function Test-MicInUse($path) {
  if (-not $path) { return $false }
  try {
    $keyName = ($path -replace ':', '') -replace '\\', '#'
    $regPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\NonPackaged\$keyName"
    $val = (Get-ItemProperty -Path $regPath -Name LastUsedTimeStop -ErrorAction SilentlyContinue).LastUsedTimeStop
    if ($null -eq $val) { return $false }
    return ([int64]$val -eq 0)
  } catch { return $false }
}

# Detect an actual remote-control session, not merely an installed/running
# service. Chrome Remote Desktop creates a per-session peer-connection process;
# its daemon/network services can remain running while nobody is connected.
# Parsec's host log emits stream FPS telemetry while a remote stream is active.
function Get-RemoteProvider {
  # Chrome Remote Desktop creates a peer-connection process for an active
  # session; its always-on daemon/network processes are intentionally ignored.
  try {
    if (Get-Process -Name remoting_desktop, remoting_peer_connection, remoting_curtain -ErrorAction SilentlyContinue) {
      return 'Chrome Remote Desktop'
    }
  } catch { }

  # Compare the current PowerShell process' session with Windows' physical
  # console session. This also detects RDP sessions that SM_REMOTESESSION alone
  # can miss on newer Windows graphics configurations.
  try {
    $currentSession = (Get-Process -Id $PID -ErrorAction Stop).SessionId
    $consoleSession = (Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' -Name GlassSessionId -ErrorAction Stop).GlassSessionId
    if ($null -ne $consoleSession -and $currentSession -ne [int]$consoleSession) {
      return 'Windows Remote Desktop'
    }
    if ([Fg]::GetSystemMetrics(0x1000) -ne 0) { return 'Windows Remote Desktop' }
  } catch { }

  # Parsec service processes can be present even with no active viewer, so do
  # not use parsecd.exe/pservice.exe alone. Require recent host stream telemetry.
  $parsecLogs = @(
    (Join-Path $env:APPDATA 'Parsec\log.txt'),
    (Join-Path $env:APPDATA 'parsec3\app\logs\main.log'),
    (Join-Path $env:PROGRAMDATA 'Parsec\log.txt'),
    (Join-Path $env:PROGRAMDATA 'parsec3\app\logs\main.log')
  )
  foreach ($logPath in $parsecLogs) {
    try {
      if (-not (Test-Path -LiteralPath $logPath)) { continue }
      $item = Get-Item -LiteralPath $logPath
      if (((Get-Date) - $item.LastWriteTime).TotalSeconds -gt 15) { continue }
      $tail = @(Get-Content -LiteralPath $logPath -Tail 120 -ErrorAction Stop)
      $lastFps = -1
      $lastEnd = -1
      for ($i = 0; $i -lt $tail.Count; $i++) {
        if ($tail[$i] -match 'FPS:\s*[0-9]+(?:\.[0-9]+)?\s*/') { $lastFps = $i }
        if ($tail[$i] -match '(?i)client.*(disconnected|exited)|Client Exit Status received|Shutdown with') {
          $lastEnd = $i
        }
      }
      # A fresh FPS record only counts when it comes after the latest end /
      # disconnect marker in the same log tail.
      if ($lastFps -gt $lastEnd) { return 'Parsec' }
    } catch { }
  }
  return $null
}

while ($true) {
  try {
    $h = [Fg]::GetForegroundWindow()
    [uint32]$procId = 0
    [void][Fg]::GetWindowThreadProcessId($h, [ref]$procId)

    $sb = New-Object System.Text.StringBuilder 1024
    [void][Fg]::GetWindowText($h, $sb, $sb.Capacity)
    $title = $sb.ToString()

    $name = ''
    $desc = ''
    $mic = $false
    if ($procId -gt 0) {
      $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
      if ($proc) {
        $name = $proc.ProcessName
        try { if ($proc.Description) { $desc = [string]$proc.Description } } catch { }
        if ($CallApps -contains $name.ToLower()) {
          $exePath = $null
          try { $exePath = $proc.Path } catch { }
          $mic = Test-MicInUse $exePath
        }
      }
    }

    $remoteProvider = Get-RemoteProvider
    $physIdle = $null
    $injected = $false
    if ([PhysInput]::Ok) {
      $nowTicks = [DateTime]::UtcNow.Ticks
      $physIdle = [math]::Round(($nowTicks - [PhysInput]::LastPhysical) / 1e7, 1)
      $injected = [PhysInput]::LastInjected -gt [PhysInput]::LastPhysical
    }
    $obj = [pscustomobject]@{
      pid            = [int]$procId
      name           = $name
      desc           = $desc
      title          = $title
      mic            = $mic
      remoteProvider = $remoteProvider
      physIdle       = $physIdle
      injectedInput  = $injected
      t              = (Get-Date).ToString('o')
    }
    Write-Output ($obj | ConvertTo-Json -Compress)
    [Console]::Out.Flush()
  } catch {
    Write-Output '{"error":"poll"}'
    [Console]::Out.Flush()
  }
  Start-Sleep -Seconds $interval
}
