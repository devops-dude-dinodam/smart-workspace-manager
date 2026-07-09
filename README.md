# Smart Workspace Manager for GNOME Shell

A GNOME Shell extension that brings **true per-monitor independent workspaces** to multi-monitor setups, inspired by macOS Mission Control / Spaces.

## What It Does

Instead of all monitors switching workspaces together (GNOME's default behavior), this extension gives every monitor its **own independent, dynamically growing set of virtual workspaces**:

- **Per-monitor switching** - switching the virtual workspace on one monitor never moves, shifts, or otherwise touches any other monitor
- **Dynamic workspaces per monitor** - switching past your last workspace on a monitor creates a new empty one automatically; empty unused ones are cleaned up automatically
- **New windows follow their monitor** - a window opened on a monitor is assigned to that monitor's current virtual workspace
- **Independent monitor contexts** - keep communication apps on your laptop while switching contexts on external displays, with zero cross-talk

## Prerequisites

- **GNOME Shell** 45+ (tested on 45, 46, 47)
- **Multi-monitor setup** (works with 2+ monitors; on a single monitor the extension still works but is equivalent to a normal dynamic-workspace GNOME session)

There is **no manual `gsettings` setup required**. The extension manages real workspace count and Mutter's `dynamic-workspaces` setting internally and automatically - see [How It Works](#-how-it-works) below.

## Installation

### Method 1: Manual Installation (Recommended)

1. **Clone the repository**:
   ```bash
   git clone https://github.com/yourusername/smart-workspace-manager.git
   cd smart-workspace-manager
   ```

2. **Copy to extensions directory and compile the settings schema**:
   ```bash
   mkdir -p ~/.local/share/gnome-shell/extensions/smart-workspace-manager@local/schemas
   cp extension.js metadata.json ~/.local/share/gnome-shell/extensions/smart-workspace-manager@local/
   cp schemas/*.gschema.xml ~/.local/share/gnome-shell/extensions/smart-workspace-manager@local/schemas/
   glib-compile-schemas ~/.local/share/gnome-shell/extensions/smart-workspace-manager@local/schemas/
   ```

3. **Restart GNOME Shell**:
   ```bash
   # X11 (Alt+F2, type 'r', press Enter)
   # Wayland (log out and back in)
   ```

4. **Enable the extension**:
   ```bash
   gnome-extensions enable smart-workspace-manager@local
   ```

### Method 2: Extension Manager

1. Download the latest release `.zip` file
2. Open **Extension Manager**
3. Click **Install from file** and select the `.zip`
4. Enable the extension

## Keybindings

- `Super+Ctrl+Left` / `Super+Ctrl+Right` - switch the virtual workspace of whichever monitor is currently under your mouse pointer
- GNOME's native `Super+PageUp` / `Super+PageDown` (and the default workspace-switch bindings) are also rebound to the same per-monitor behavior, so existing muscle memory keeps working - just scoped to the monitor under the pointer instead of the whole session
- Keybindings are configurable via `gsettings` under `org.gnome.shell.extensions.smart-workspace-manager` (or a future preferences UI)

## How It Works

### The Canvas + Parking Model

GNOME/Mutter only has one global "active workspace" concept shared by every monitor - there's no native per-monitor workspace. This extension works around that by:

1. Pinning the real active workspace to a single always-on "canvas" workspace for the extension's whole lifetime.
2. Tracking each monitor's virtual workspaces (called *slots*) entirely in the extension's own memory - each monitor has its own independent, dynamically-sized list of slots.
3. When you switch a monitor's virtual workspace: that monitor's currently-visible windows are moved off the canvas onto a spare real "parking" workspace (invisible storage), and the target slot's windows are moved from parking onto the canvas, positioned on that monitor.
4. **Every other monitor's windows are already sitting on the canvas and are never touched** - this is what makes the independence real rather than a compensating illusion.

### Dynamic Workspace Growth

Each monitor's slot list grows and shrinks on demand, like macOS Spaces:
- Switching past your last slot on a monitor creates a new empty one and switches to it.
- Switching before your first slot is a no-op (there's no wraparound).
- An empty slot that isn't currently shown gets cleaned up automatically. The slot you're currently viewing is never removed, even if empty, and a monitor always has at least one slot.

The pool of real GNOME workspaces used for parking is sized to how many *distinct hidden slots currently have windows in them*, not to the total number of virtual slots you've ever created - so it stays small (bounded by open window count) no matter how many spaces you've clicked through in a session. Mutter's own `dynamic-workspaces` setting is forced off internally (and restored to whatever you had it set to when you disable the extension) so GNOME's own workspace auto-management doesn't fight the extension's own pool management.

### Example Scenario

- **Monitor 1** (Laptop): Slack, on slot 1
- **Monitor 2** (External): Browser + Code Editor, on slot 1

You switch Monitor 2 to slot 2 (a fresh, empty space) and open a code editor there:

- **Monitor 1**: Completely unaffected - still showing Slack on slot 1
- **Monitor 2**: Browser + Code Editor are parked (invisible), new slot 2 shows the freshly opened editor

Switch Monitor 2 back to slot 1, and Browser + Code Editor reappear exactly as you left them - Monitor 1 never moved.

## Troubleshooting

### Extension not working?
```bash
# Check if enabled
gnome-extensions list --enabled | grep smart-workspace

# Check for errors
journalctl -f -o cat /usr/bin/gnome-shell
```

### Trackpad 3/4-finger swipe still switches everything at once
This is a known, permanent limitation, not a bug: native trackpad workspace-switch gestures are handled by Mutter/Clutter below the level extensions can hook into, with no per-monitor scoping available. If you rely on per-monitor independence, disable the OS-level workspace-switch gesture in **Settings → Multitasking** and use the extension's keybindings (or the rebound native `Super+PageUp/PageDown`) instead. If you do use the gesture anyway, the extension detects the resulting workspace change and snaps back to its internal canvas workspace automatically, so it won't desync permanently - but the gesture itself won't behave per-monitor.

### A window seems to have disappeared
Windows are never destroyed by this extension - only moved between real workspaces. If a window seems missing, check the other virtual workspace slots on its owning monitor (indicated by the small `N/M` label in the corner of each monitor). Disabling the extension (`gnome-extensions disable smart-workspace-manager@local`) restores every tracked window onto a single visible workspace.

### Windows with "Always on Visible Workspace" set
These are intentionally exempt from per-monitor slot tracking and behave as normal GNOME sticky windows, always visible regardless of which slot is active.

## Configuration

v1 has a lightweight per-monitor `N/M` indicator label showing the current slot index and count for that monitor - no GUI preferences panel yet.

### Areas for enhancement (contributions welcome):
- GUI preferences panel for keybindings
- Richer per-monitor overview/thumbnail UI (replacing the current text indicator)
- Persisting slot layout across GNOME Shell restarts
- Smarter monitor-identity matching on hot-plug (currently best-effort by monitor index/geometry)

### Development Setup

1. Fork and clone the repository
2. Make changes to `extension.js` (and `schemas/*.gschema.xml` if adding settings)
3. Recompile the schema and test with `gnome-extensions disable/enable smart-workspace-manager@local`
4. Submit a pull request

## Technical Notes

### Why This Approach?

Earlier iterations of this extension tried to fake independence by shifting windows on other monitors to compensate whenever the single global workspace index changed. That still relied on GNOME's single global active-workspace index, was fragile (windows could be silently dropped if the compensating target workspace was out of bounds), and wasn't real independence - it was a visible illusion built on top of a shared state.

The current design instead keeps the real GNOME workspace machinery pinned to one canvas workspace and never lets it move during normal use, building genuine per-monitor state entirely inside the extension. It's a clever (if unusual) way to make GNOME behave like macOS without fighting Mutter's core single-workspace-index architecture.

### Known Risks / Limitations

- `change_workspace()` / `move_to_monitor()` sequencing may need per-shell-version tuning to fully avoid flicker or focus-steal during a switch.
- Fullscreen windows have historically had flaky Mutter behavior around workspace switches - test carefully if you rely on fullscreen apps.
- Growing/shrinking real workspace count at runtime may visibly perturb other extensions that watch `num-workspaces` (e.g. Dash to Dock) - report compatibility issues you hit.
- Overriding GNOME's native workspace-switch keybindings conflicts with any other extension doing the same override - this combination isn't supported.
- Monitor hot-plug/unplug uses a best-effort match (assumes removed monitors are the highest-indexed ones); windows are never lost, but may get regrouped under the wrong monitor if you swap two identical displays between ports.

## Contributing

Contributions welcome! This extension pushes GNOME's workspace system in ways it wasn't designed for, so there's room for improvement.

## License

MIT License - see [LICENSE](LICENSE) file for details.

## Acknowledgments

- GNOME Shell developers for the extensible architecture
- Community feedback and testing
- Inspired by macOS Mission Control / Spaces behavior

---

## Compatibility

| GNOME Version | Status | Notes |
|---------------|--------|--------|
| 45.x | Tested | |
| 46.x | Tested | |
| 47.x | Should work | |
