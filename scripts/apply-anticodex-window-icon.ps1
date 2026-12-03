# Keep the window icon and restore the native tray registration during startup.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][int]$TargetProcessId,
    [Parameter(Mandatory = $true)][string]$IconPath
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $IconPath -PathType Leaf)) {
    throw "Anti-Codex window icon is missing: $IconPath"
}

if (-not ("AntiCodex.Native.WindowIconKeeper" -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

namespace AntiCodex.Native
{
    public static class WindowIconKeeper
    {
        private const uint ImageIcon = 1;
        private const uint LoadFromFile = 0x00000010;
        private const uint DefaultSize = 0x00000040;
        private const uint WindowMessageSetIcon = 0x0080;
        private const int IconSmall = 0;
        private const int IconBig = 1;
        private static readonly Guid TrayGuid = new Guid("a91c0de5-7b42-4fa8-9d31-2e6c5b7048f3");
        private delegate bool WindowCallback(IntPtr window, IntPtr context);

        [StructLayout(LayoutKind.Sequential)]
        private struct NotifyIconIdentifier
        {
            public uint Size;
            public IntPtr Window;
            public uint IconId;
            public Guid IconGuid;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Rect
        {
            public int Left, Top, Right, Bottom;
        }

        [DllImport("shell32.dll")]
        private static extern int Shell_NotifyIconGetRect(ref NotifyIconIdentifier icon, out Rect bounds);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(WindowCallback callback, IntPtr context);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern uint RegisterWindowMessage(string message);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr LoadImage(
            IntPtr instance,
            string name,
            uint type,
            int width,
            int height,
            uint flags);

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(
            IntPtr window,
            uint message,
            IntPtr wParam,
            IntPtr lParam);

        public static bool Apply(IntPtr window, string iconPath)
        {
            if (window == IntPtr.Zero || String.IsNullOrWhiteSpace(iconPath)) return false;
            IntPtr big = LoadImage(IntPtr.Zero, iconPath, ImageIcon, 32, 32, LoadFromFile | DefaultSize);
            IntPtr small = LoadImage(IntPtr.Zero, iconPath, ImageIcon, 16, 16, LoadFromFile | DefaultSize);
            if (big != IntPtr.Zero) SendMessage(window, WindowMessageSetIcon, new IntPtr(IconBig), big);
            if (small != IntPtr.Zero) SendMessage(window, WindowMessageSetIcon, new IntPtr(IconSmall), small);
            return big != IntPtr.Zero || small != IntPtr.Zero;
        }

        public static bool HasTrayIcon()
        {
            var icon = new NotifyIconIdentifier
            {
                Size = (uint)Marshal.SizeOf(typeof(NotifyIconIdentifier)),
                IconGuid = TrayGuid
            };
            Rect bounds;
            return Shell_NotifyIconGetRect(ref icon, out bounds) == 0;
        }

        public static bool RequestTrayRegistration(uint processId)
        {
            IntPtr trayWindow = IntPtr.Zero;
            EnumWindows((window, context) =>
            {
                uint owner;
                GetWindowThreadProcessId(window, out owner);
                if (owner != processId) return true;
                var name = new StringBuilder(128);
                GetClassName(window, name, name.Capacity);
                if (name.ToString() != "OwlElectron_NotifyIconHostWindow") return true;
                trayWindow = window;
                return false;
            }, IntPtr.Zero);
            if (trayWindow == IntPtr.Zero) return false;

            // Reuse the tray host's normal Explorer restart handler.
            uint message = RegisterWindowMessage("TaskbarCreated");
            uint trayOwner;
            GetWindowThreadProcessId(trayWindow, out trayOwner);
            return message != 0 && trayOwner == processId &&
                PostMessage(trayWindow, message, IntPtr.Zero, IntPtr.Zero);
        }
    }
}
'@
}

$process = Get-Process -Id $TargetProcessId -ErrorAction Stop
$installRoot = Join-Path $env:LOCALAPPDATA "Anti-Codex"
$appExecutable = Join-Path $installRoot "codex-patched-app\Anti-Codex.exe"
$checkTray = $false
if ($process.Path -ieq $appExecutable) {
    try {
        $hostMarker = Get-Content -LiteralPath (Join-Path $installRoot "codex-patched-app.ok") -Raw | ConvertFrom-Json
        $checkTray = $hostMarker.criticalPatches -contains "windows-tray-icon"
    } catch {
        $checkTray = $false
    }
}
$trayCheckUntil = $null
$nextTrayCheck = $null
$trayRegistrationRequested = $false
$lastWindow = [IntPtr]::Zero
$applied = $false
while (-not $process.HasExited) {
    $process.Refresh()
    $window = [IntPtr]$process.MainWindowHandle
    if ($window -ne [IntPtr]::Zero -and $window -ne $lastWindow) {
        $applied = [AntiCodex.Native.WindowIconKeeper]::Apply($window, $IconPath)
        if ($applied) {
            $lastWindow = $window
            [pscustomobject]@{
                ok = $true
                pid = $TargetProcessId
                hwnd = [int64]$window
            } | ConvertTo-Json -Compress | ForEach-Object { [Console]::Out.WriteLine($_) }
            [Console]::Out.Flush()
        }
    }
    if ($checkTray -and $applied) {
        $now = [DateTime]::UtcNow
        if ($null -eq $trayCheckUntil) {
            $nextTrayCheck = $now.AddSeconds(2)
            $trayCheckUntil = $now.AddSeconds(15)
        } elseif ($now -ge $trayCheckUntil) {
            $checkTray = $false
        } elseif ($now -ge $nextTrayCheck) {
            # Explorer can still report the previous process's tray rectangle during a restart.
            if (-not $trayRegistrationRequested -or -not [AntiCodex.Native.WindowIconKeeper]::HasTrayIcon()) {
                $requested = [AntiCodex.Native.WindowIconKeeper]::RequestTrayRegistration([uint32]$TargetProcessId)
                $trayRegistrationRequested = $trayRegistrationRequested -or $requested
            }
            $nextTrayCheck = $now.AddSeconds(3)
        }
    }
    Start-Sleep -Milliseconds 250
}

if (-not $applied) {
    throw "Anti-Codex main window never exposed a usable taskbar icon handle."
}
