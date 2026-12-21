import { execFile } from 'child_process';
import { promises as dns } from 'dns';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { setTimeout as pause } from 'timers/promises';
import { SurfsharkConfig } from './config';
import { REGISTRY_HOST } from './connectionWatchdog';

const execFileAsync = promisify(execFile);
const LOG_PREFIX = '[registry-service]';
const POWERSHELL_EXE = 'powershell.exe';
const TUNNEL_POLL_MILLISECONDS = 1000;
// The app's own switch takes a few seconds even when DNS is cached (the old exit drops, the new one comes up).
const MIN_SETTLE_MILLISECONDS = 4000;

/**
 * Drives Surfshark's Windows app through its own UI: the app has no CLI, so the PowerShell script below
 * finds its window with UI Automation, types the city into the search box, selects it and clicks Connect.
 *
 * The script is embedded so the service keeps working straight out of `tsc` (non-.ts files are not copied
 * to dist-scripts). Set SURFSHARK_PS_PATH to an external .ps1 to tune the UI selectors on the office PC:
 *   powershell -File scripts\service\surfshark-switch.ps1 -City "New York" -Discover
 */
const SURFSHARK_PS_SCRIPT = `
param(
    [Parameter(Mandatory = $true)][string]$City,
    [string]$WindowTitle = 'Surfshark',
    [switch]$Discover
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SurfsharkWin32 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
}
'@

function Write-Step { param([string]$Message) Write-Host "[surfshark] $Message" }

function Get-WindowByTitlePart {
    param([string]$Part)
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Window)
    $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
    foreach ($window in $windows) {
        if ($window.Current.Name -and $window.Current.Name -like "*$Part*") {
            return $window
        }
    }
    return $null
}

function Bring-ToForeground {
    param($Element)
    $hwnd = [IntPtr]$Element.Current.NativeWindowHandle
    if ([SurfsharkWin32]::IsIconic($hwnd)) {
        [SurfsharkWin32]::ShowWindow($hwnd, 9) | Out-Null
    }
    [SurfsharkWin32]::SetForegroundWindow($hwnd) | Out-Null
    Start-Sleep -Milliseconds 600
}

function Find-ByType {
    param($Root, $ControlType)
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ControlType)
    return $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Find-ByName {
    param($Root, [string]$Name)
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
    return $Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condition)
}

function Invoke-OrSelect {
    param($Element, [string]$What)
    $pattern = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
        Write-Step "clicked: $What"
        return
    }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $pattern.Select()
        Write-Step "selected: $What"
        return
    }
    # Fallback for controls without Invoke/SelectionItem (some popups): click the center of the element with the mouse.
    $rect = $Element.Current.BoundingRectangle
    if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
        $x = [int]($rect.X + $rect.Width / 2)
        $y = [int]($rect.Y + $rect.Height / 2)
        [SurfsharkWin32]::SetCursorPos($x, $y) | Out-Null
        Start-Sleep -Milliseconds 120
        [SurfsharkWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        [SurfsharkWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
        Write-Step "clicked (mouse): $What"
        return
    }
    throw "cannot click or select: $What"
}

function Get-RootWindows {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Window)
    return $root.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
}

function Find-ButtonMatching {
    param($Root, [string]$Pattern)
    $buttons = Find-ByType -Root $Root -ControlType ([System.Windows.Automation.ControlType]::Button)
    foreach ($button in $buttons) {
        if ($button.Current.Name -and $button.Current.Name -match $Pattern) { return $button }
    }
    return $null
}

# When Surfshark is already connected, selecting another location pops up "Change VPN location?" and nothing
# happens until Continue is pressed. Look for that button in the app window first, then in its own dialog window.
function Confirm-LocationChange {
    param($Root, [string]$WindowTitle)
    $deadline = (Get-Date).AddSeconds(6)
    while ((Get-Date) -lt $deadline) {
        $continueButton = Find-ByName -Root $Root -Name 'Continue'
        if (-not $continueButton) { $continueButton = Find-ButtonMatching -Root $Root -Pattern '^\\s*Continue\\s*$' }
        if (-not $continueButton) {
            foreach ($rootWindow in (Get-RootWindows)) {
                # The popup can live in its own top-level window: accept any window of the same Surfshark process.
                $sameApp = ($rootWindow.Current.ProcessId -eq $Root.Current.ProcessId)
                $titleMatch = $rootWindow.Current.Name -and ($rootWindow.Current.Name -like "*$WindowTitle*" -or $rootWindow.Current.Name -like "*VPN location*")
                if ($sameApp -or $titleMatch) {
                    $continueButton = Find-ByName -Root $rootWindow -Name 'Continue'
                    if (-not $continueButton) { $continueButton = Find-ButtonMatching -Root $rootWindow -Pattern '^\\s*Continue\\s*$' }
                    if ($continueButton) { break }
                }
            }
        }
        if ($continueButton) {
            Invoke-OrSelect -Element $continueButton -What 'Continue (change VPN location)'
            return $true
        }
        Start-Sleep -Milliseconds 400
    }
    return $false
}

function Dump-Tree {
    param($Root, [int]$Depth = 0, [System.Text.StringBuilder]$Builder)
    foreach ($child in $Root.FindAll(
        [System.Windows.Automation.TreeScope]::Children,
        [System.Windows.Automation.Condition]::TrueCondition)) {
        $indent = '  ' * $Depth
        $name = $child.Current.Name
        $autoId = $child.Current.AutomationId
        $line = "$indent$($child.Current.ControlType.ProgrammaticName) name='$name' id='$autoId' focusable=$($child.Current.IsKeyboardFocusable)"
        [void]$Builder.AppendLine($line)
        Dump-Tree -Root $child -Depth ($Depth + 1) -Builder $Builder
    }
}

$window = Get-WindowByTitlePart -Part $WindowTitle
if (-not $window) {
    throw "Surfshark window not found. Looked for a window whose title contains '$WindowTitle'. Is the Surfshark app open and signed in?"
}
Write-Step "found window: $($window.Current.Name)"
Bring-ToForeground -Element $window

if ($Discover) {
    $builder = New-Object System.Text.StringBuilder
    Dump-Tree -Root $window -Builder $builder
    Write-Host "----- UI Automation tree (Surfshark) -----"
    Write-Host $builder.ToString()
    return
}

# 1) Search for the city.
$edits = Find-ByType -Root $window -ControlType ([System.Windows.Automation.ControlType]::Edit)
$search = $null
foreach ($edit in $edits) {
    if ($edit.Current.IsKeyboardFocusable) { $search = $edit; break }
}
if (-not $search -and $edits.Count -gt 0) { $search = $edits[0] }
if (-not $search) {
    throw "No search box found in the Surfshark window. Run with -Discover to see the UI tree and adjust the selectors."
}
$valuePattern = $search.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
$valuePattern.SetValue($City)
Write-Step "searched for: $City"
Start-Sleep -Milliseconds 1200

# 2) Pick the matching location from the list (selecting it usually connects).
$listItems = Find-ByType -Root $window -ControlType ([System.Windows.Automation.ControlType]::ListItem)
$match = $null
foreach ($item in $listItems) {
    if ($item.Current.Name -and $item.Current.Name -like "*$City*") { $match = $item; break }
}
if ($match) {
    Invoke-OrSelect -Element $match -What "location '$City'"
} else {
    Write-Step "no list item matched '$City'; pressing Enter to take the top search result"
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
}

# 3) If Surfshark asks "Change VPN location?", press Continue.
Start-Sleep -Milliseconds 600
$confirmed = Confirm-LocationChange -Root $window -WindowTitle $WindowTitle

# 4) If no confirmation dialog appeared, click Connect when the selection did not connect on its own.
if (-not $confirmed) {
    Start-Sleep -Milliseconds 400
    $connect = Find-ByName -Root $window -Name 'Connect'
    if (-not $connect) { $connect = Find-ButtonMatching -Root $window -Pattern 'Connect' }
    if ($connect) {
        Invoke-OrSelect -Element $connect -What "Connect"
        # Clicking Connect can raise the same confirmation dialog too.
        [void](Confirm-LocationChange -Root $window -WindowTitle $WindowTitle)
    } else {
        Write-Step "no 'Connect' button found; the location selection may have auto-connected"
    }
}

Start-Sleep -Milliseconds 1500
Write-Step "done"
`;

/**
 * Rotates Surfshark between US cities and keeps the switch requests in a queue so two lookups (or a lookup
 * and the connection watchdog) never move the VPN at the same time.
 */
export class SurfsharkController {
  private currentIndex = -1;
  private inFlight: Promise<unknown> = Promise.resolve();

  constructor(private readonly config: SurfsharkConfig) {}

  public isEnabled(): boolean {
    return this.config.enabled;
  }

  public getCityCount(): number {
    return this.config.cities.length;
  }

  /** The city of the last switch this service asked for, whether or not it went through. None before the first rotation. */
  public getLastRequestedCity(): string | undefined {
    return this.config.cities[this.currentIndex];
  }

  /** Connects to a specific city (serialized with the other switches). */
  public async connect(city: string): Promise<void> {
    await this.serialize(() => this.connectRaw(city));
  }

  /** Connects to the next city in the round-robin and waits for the tunnel to come up. Returns the city. */
  public async connectToNextCity(): Promise<string> {
    if (this.config.cities.length === 0) {
      throw new Error('Surfshark has no US cities to rotate through.');
    }
    return this.serialize(async () => {
      this.currentIndex = (this.currentIndex + 1) % this.config.cities.length;
      const city = this.config.cities[this.currentIndex];
      await this.connectRaw(city);
      return city;
    });
  }

  // Runs one switch at a time; a failure never breaks the queue for the next caller.
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.inFlight.then(task, task);
    this.inFlight = run.then(() => undefined, () => undefined);
    return run;
  }

  private async connectRaw(city: string): Promise<void> {
    const scriptPath = await this.getScriptPath();
    try {
      console.log(`${LOG_PREFIX} asking Surfshark to connect to ${city}...`);
      await execFileAsync(
        POWERSHELL_EXE,
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-City', city, '-WindowTitle', this.config.windowTitle],
        { timeout: this.config.connectTimeoutMilliseconds, windowsHide: true }
      );
      console.log(`${LOG_PREFIX} Surfshark accepted the request for ${city}; waiting for the tunnel...`);
      await this.waitForTunnelUp();
      console.log(`${LOG_PREFIX} Surfshark is connected to ${city}.`);
    } finally {
      if (!this.config.scriptPath && scriptPath.startsWith(os.tmpdir())) {
        fs.rmSync(scriptPath, { force: true });
      }
    }
  }

  private async getScriptPath(): Promise<string> {
    if (this.config.scriptPath) {
      if (!fs.existsSync(this.config.scriptPath)) {
        throw new Error(`SURFSHARK_PS_PATH is set to "${this.config.scriptPath}" but no file exists there.`);
      }
      return this.config.scriptPath;
    }
    const scriptPath = path.join(os.tmpdir(), 'surfshark-switch.ps1');
    fs.writeFileSync(scriptPath, SURFSHARK_PS_SCRIPT, 'utf-8');
    return scriptPath;
  }

  // Waits a minimum settle for the app to move tunnels, then until the Registry's name resolves again (or the deadline).
  private async waitForTunnelUp(): Promise<void> {
    const deadline = Date.now() + this.config.settleMilliseconds;
    await pause(Math.min(MIN_SETTLE_MILLISECONDS, this.config.settleMilliseconds));
    while (Date.now() < deadline) {
      try {
        await dns.resolve4(REGISTRY_HOST);
        return;
      } catch {
        await pause(TUNNEL_POLL_MILLISECONDS);
      }
    }
    console.warn(
      `${LOG_PREFIX} ${REGISTRY_HOST} still does not resolve after ${Math.round(this.config.settleMilliseconds / 1000)} s; the next attempt will tell.`
    );
  }
}
