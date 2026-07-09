// extension.js - Smart Workspace Manager
//
// True per-monitor independent virtual workspaces (macOS Mission Control style).
// The real GNOME active workspace is pinned to a single "canvas" workspace for
// the extension's whole lifetime; per-monitor "virtual workspace" switching is
// implemented entirely by moving windows between the canvas and real "parking"
// workspaces used purely as invisible storage. Switching a virtual workspace on
// one monitor therefore never touches any other monitor's windows.
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const PARKING_SLACK = 2;
const PARKING_SHRINK_DELAY_MS = 3000;

function logMsg(msg) {
    console.log(`SmartWorkspaceManager: ${msg}`);
}

// Owns the pool of real GNOME workspaces used purely as invisible storage bins
// for virtual workspace slots that aren't currently visible on any monitor.
// Sized to live window count, not cumulative virtual slots ever created.
//
// `_all` tracks every real workspace this pool has ever created, whether it is
// currently free or checked out to a slot (slot.realWorkspace). destroyAll()
// must be able to remove checked-out bins too - by the time it's called, the
// caller (SmartWorkspaceManager.destroy) has already emptied every slot, so
// every bin in `_all` is safe to remove regardless of which list it's in.
class ParkingPool {
    constructor(workspaceManager) {
        this._wm = workspaceManager;
        this._free = [];
        this._all = new Set();
        this._shrinkTimeoutId = null;
    }

    acquire() {
        let ws = this._free.pop();
        if (!ws) {
            const timestamp = global.get_current_time();
            ws = this._wm.append_new_workspace(false, timestamp);
            this._all.add(ws);
        }
        return ws;
    }

    release(ws) {
        if (!ws)
            return;
        this._free.push(ws);
        this._scheduleShrink();
    }

    _scheduleShrink() {
        if (this._shrinkTimeoutId)
            return;
        this._shrinkTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PARKING_SHRINK_DELAY_MS, () => {
            this._shrinkTimeoutId = null;
            this._shrink();
            return GLib.SOURCE_REMOVE;
        });
    }

    _shrink() {
        while (this._free.length > PARKING_SLACK) {
            const ws = this._free.shift();
            try {
                if (ws && ws.list_windows().length === 0) {
                    this._wm.remove_workspace(ws, global.get_current_time());
                    this._all.delete(ws);
                }
            } catch (e) {
                logMsg(`Error shrinking parking pool: ${e}`);
            }
        }
    }

    destroyAll() {
        if (this._shrinkTimeoutId) {
            GLib.source_remove(this._shrinkTimeoutId);
            this._shrinkTimeoutId = null;
        }
        for (const ws of this._all) {
            try {
                if (this._wm.get_n_workspaces() > 1)
                    this._wm.remove_workspace(ws, global.get_current_time());
            } catch (e) {
                logMsg(`Error tearing down parking pool: ${e}`);
            }
        }
        this._free = [];
        this._all.clear();
    }
}

// Registers the extension's own per-monitor switch keybindings and takes over
// GNOME's native workspace-switch keybindings so muscle-memory shortcuts route
// into the per-monitor handler instead of moving the real global workspace index.
// Native trackpad swipe gestures cannot be intercepted per-monitor (Mutter/Clutter
// level, no monitor-scoping hook) - not attempted here, see README limitations.
class KeybindingManager {
    constructor(settings, switchCallback) {
        this._settings = settings;
        this._switchCallback = switchCallback;
        this._nativeOverridden = [];
    }

    enable() {
        Main.wm.addKeybinding(
            'switch-monitor-workspace-left',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._switchCallback('left')
        );
        Main.wm.addKeybinding(
            'switch-monitor-workspace-right',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._switchCallback('right')
        );

        for (const name of ['switch-to-workspace-left', 'switch-to-workspace-right']) {
            const direction = name.endsWith('left') ? 'left' : 'right';
            Main.wm.setCustomKeybindingHandler(name, Shell.ActionMode.ALL, () => this._switchCallback(direction));
            this._nativeOverridden.push(name);
        }
    }

    disable() {
        Main.wm.removeKeybinding('switch-monitor-workspace-left');
        Main.wm.removeKeybinding('switch-monitor-workspace-right');

        for (const name of this._nativeOverridden)
            Main.wm.setCustomKeybindingHandler(name, Shell.ActionMode.ALL, null);
        this._nativeOverridden = [];
    }
}

// Lightweight per-monitor "N/M" label showing that monitor's current virtual
// workspace slot index and count. v1 UI only - not a full overview replacement.
const PanelIndicator = GObject.registerClass(
class PanelIndicator extends St.Widget {
    _init(monitorIndex) {
        super._init({reactive: false});
        this._label = new St.Label({
            style: 'color: white; background-color: rgba(0,0,0,0.55); padding: 2px 8px; '
                + 'border-radius: 4px; font-size: 10px;',
        });
        this.add_child(this._label);
        this.setPositionForMonitor(monitorIndex);
    }

    setPositionForMonitor(monitorIndex) {
        const monitor = Main.layoutManager.monitors[monitorIndex];
        if (!monitor)
            return;
        this.set_position(monitor.x + 12, monitor.y + 4);
    }

    setState(currentIndex, total) {
        this._label.set_text(`${currentIndex + 1}/${total}`);
    }
});

const SmartWorkspaceManager = GObject.registerClass(
class SmartWorkspaceManager extends GObject.Object {
    _init(extensionObj) {
        super._init();
        this._extension = extensionObj;
    }

    enable() {
        this._settings = this._extension.getSettings();
        this._workspaceManager = global.workspace_manager;
        this._monitors = new Map();
        this._windowOwner = new Map();
        this._windowSignalIds = new Map();
        this._indicators = new Map();
        this._nextSlotId = 1;
        this._switchingInProgress = false;
        this._prevDynamicWorkspaces = null;

        this._forceStaticWorkspaces();

        this._canvasWorkspace = this._workspaceManager.get_active_workspace();
        this._parkingPool = new ParkingPool(this._workspaceManager);

        this._initializeExistingWindows();

        for (const monitorIndex of this._monitors.keys())
            this._createIndicator(monitorIndex);
        this._snapshotMonitorGeometry();

        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => this._onMonitorsChanged());
        this._windowCreatedId = global.display.connect('window-created', (display, win) => this._onWindowCreated(win));
        this._activeWorkspaceChangedId = this._workspaceManager.connect(
            'active-workspace-changed', () => this._onActiveWorkspaceChanged());

        this._keybindings = new KeybindingManager(this._settings, direction => this._handleSwitchRequest(direction));
        this._keybindings.enable();

        logMsg('enabled');
    }

    _forceStaticWorkspaces() {
        this._mutterSettings = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this._prevDynamicWorkspaces = this._mutterSettings.get_boolean('dynamic-workspaces');
        if (this._prevDynamicWorkspaces)
            this._mutterSettings.set_boolean('dynamic-workspaces', false);
    }

    _restoreDynamicWorkspaces() {
        if (this._mutterSettings && this._prevDynamicWorkspaces !== null)
            this._mutterSettings.set_boolean('dynamic-workspaces', this._prevDynamicWorkspaces);
        this._prevDynamicWorkspaces = null;
    }

    _createMonitorState() {
        const slot = {id: this._nextSlotId++, windows: new Set(), realWorkspace: null};
        return {slots: [slot], currentSlotId: slot.id};
    }

    // Collapses any pre-existing multi-workspace layout onto the canvas workspace,
    // grouping each monitor's currently-open windows into that monitor's first slot.
    _initializeExistingWindows() {
        const monitors = Main.layoutManager.monitors;
        for (let i = 0; i < monitors.length; i++)
            this._monitors.set(i, this._createMonitorState());

        const numWorkspaces = this._workspaceManager.get_n_workspaces();
        for (let wsIndex = 0; wsIndex < numWorkspaces; wsIndex++) {
            const workspace = this._workspaceManager.get_workspace_by_index(wsIndex);
            if (!workspace)
                continue;

            for (const win of workspace.list_windows()) {
                if (win.is_on_all_workspaces())
                    continue;

                const monitorIndex = win.get_monitor();
                const state = this._monitors.get(monitorIndex);
                if (!state)
                    continue;

                const slot = state.slots[0];
                slot.windows.add(win);
                this._windowOwner.set(win.get_stable_sequence(), {monitorIndex, slotId: slot.id});

                if (workspace !== this._canvasWorkspace) {
                    try {
                        win.change_workspace(this._canvasWorkspace);
                    } catch (e) {
                        logMsg(`Error moving existing window onto canvas: ${e}`);
                    }
                }
            }
        }
    }

    _handleSwitchRequest(direction) {
        const [x, y] = global.get_pointer();
        const monitors = Main.layoutManager.monitors;
        let monitorIndex = -1;

        for (let i = 0; i < monitors.length; i++) {
            const m = monitors[i];
            if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height) {
                monitorIndex = i;
                break;
            }
        }
        if (monitorIndex < 0)
            monitorIndex = Main.layoutManager.primaryIndex;

        this._switchMonitorSlot(monitorIndex, direction);
    }

    // Touches only the switching monitor's own slots. Other monitors' windows are
    // already sitting on canvas and are never enumerated here, so they never move.
    _switchMonitorSlot(monitorIndex, direction) {
        const state = this._monitors.get(monitorIndex);
        if (!state || this._switchingInProgress)
            return;

        this._switchingInProgress = true;
        try {
            const idx = state.slots.findIndex(s => s.id === state.currentSlotId);
            const oldSlot = state.slots[idx];
            let newIdx = direction === 'right' ? idx + 1 : idx - 1;
            let newSlot;

            if (newIdx < 0) {
                return; // Floor - no wraparound past the first slot.
            } else if (newIdx >= state.slots.length) {
                newSlot = {id: this._nextSlotId++, windows: new Set(), realWorkspace: null};
                state.slots.push(newSlot); // Dynamic growth past the last slot.
            } else {
                newSlot = state.slots[newIdx];
            }

            if (newSlot.id === oldSlot.id)
                return;

            if (oldSlot.windows.size > 0) {
                const bin = this._parkingPool.acquire();
                oldSlot.realWorkspace = bin;
                for (const win of oldSlot.windows) {
                    try {
                        win.change_workspace(bin);
                    } catch (e) {
                        logMsg(`Error parking window: ${e}`);
                    }
                }
            }

            for (const win of newSlot.windows) {
                try {
                    if (win.get_workspace() !== this._canvasWorkspace)
                        win.change_workspace(this._canvasWorkspace);
                    if (win.get_monitor() !== monitorIndex)
                        win.move_to_monitor(monitorIndex);
                } catch (e) {
                    logMsg(`Error restoring window: ${e}`);
                }
            }
            if (newSlot.realWorkspace) {
                this._parkingPool.release(newSlot.realWorkspace);
                newSlot.realWorkspace = null;
            }

            state.currentSlotId = newSlot.id;
            this._sweepEmptySlots(monitorIndex);
            this._updateIndicator(monitorIndex);
        } finally {
            this._switchingInProgress = false;
        }
    }

    // Removes empty, non-current slots. The current slot is never removed even if
    // empty, which also guarantees at least one slot always remains on a monitor.
    _sweepEmptySlots(monitorIndex) {
        const state = this._monitors.get(monitorIndex);
        if (!state)
            return;
        state.slots = state.slots.filter(slot => slot.id === state.currentSlotId || slot.windows.size > 0);
    }

    // 'shown' is the idiomatic way to wait until a new window's placement has
    // settled before tagging it, but isn't guaranteed available on every Meta
    // version - fall back to tracking on the next idle so windows are never
    // silently left untracked if that connect() throws.
    _onWindowCreated(win) {
        let shownId = null;
        try {
            shownId = win.connect('shown', () => {
                win.disconnect(shownId);
                const ids = this._windowSignalIds.get(win);
                if (ids)
                    ids.shownId = null;
                this._trackNewWindow(win);
            });
        } catch (e) {
            logMsg(`'shown' signal unavailable (${e}), tracking window on next idle instead`);
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (win && !win.is_destroyed?.())
                    this._trackNewWindow(win);
                return GLib.SOURCE_REMOVE;
            });
        }
        const unmanagedId = win.connect('unmanaged', () => this._untrackWindow(win));
        this._windowSignalIds.set(win, {shownId, unmanagedId});
    }

    _trackNewWindow(win) {
        if (win.is_on_all_workspaces())
            return;

        const monitorIndex = win.get_monitor();
        const state = this._monitors.get(monitorIndex);
        if (!state)
            return;

        const slot = state.slots.find(s => s.id === state.currentSlotId);
        slot.windows.add(win);
        this._windowOwner.set(win.get_stable_sequence(), {monitorIndex, slotId: slot.id});

        try {
            if (win.get_workspace() !== this._canvasWorkspace)
                win.change_workspace(this._canvasWorkspace);
        } catch (e) {
            logMsg(`Error placing new window on canvas: ${e}`);
        }
        this._updateIndicator(monitorIndex);
    }

    _untrackWindow(win) {
        const seq = win.get_stable_sequence();
        const owner = this._windowOwner.get(seq);
        if (owner) {
            const state = this._monitors.get(owner.monitorIndex);
            if (state) {
                const slot = state.slots.find(s => s.id === owner.slotId);
                if (slot) {
                    slot.windows.delete(win);
                    this._sweepEmptySlots(owner.monitorIndex);
                    this._updateIndicator(owner.monitorIndex);
                }
            }
            this._windowOwner.delete(seq);
        }

        const ids = this._windowSignalIds.get(win);
        if (ids && ids.shownId) {
            try {
                win.disconnect(ids.shownId);
            } catch (e) {
                // Window is already gone.
            }
        }
        this._windowSignalIds.delete(win);
    }

    _snapshotMonitorGeometry() {
        this._monitorGeometry = new Map();
        const monitors = Main.layoutManager.monitors;
        for (let i = 0; i < monitors.length; i++) {
            const m = monitors[i];
            this._monitorGeometry.set(i, {x: m.x, y: m.y, width: m.width, height: m.height});
        }
    }

    // Monitor re-indexing on hot-plug is handled by matching old monitors to new
    // ones by exact geometry (position+size), so a surviving monitor keeps its
    // slots even if GNOME renumbers it (e.g. unplugging a middle monitor shifts
    // higher-indexed ones down). Monitors with no geometry match are treated as
    // removed and merged onto their geometrically nearest survivor. This is still
    // best-effort - two identical displays swapped port-to-port can be
    // misidentified - but windows are never lost, only possibly regrouped.
    _onMonitorsChanged() {
        const newMonitors = Main.layoutManager.monitors;
        const oldGeometry = this._monitorGeometry;
        const oldStates = this._monitors;

        const geometryMatch = (g, m) => g.x === m.x && g.y === m.y && g.width === m.width && g.height === m.height;
        const matchedOldIndices = new Set();
        const newStates = new Map();

        for (let newIndex = 0; newIndex < newMonitors.length; newIndex++) {
            const m = newMonitors[newIndex];
            let matchedOldIndex = -1;
            for (const [oldIndex, g] of oldGeometry) {
                if (matchedOldIndices.has(oldIndex))
                    continue;
                if (geometryMatch(g, m)) {
                    matchedOldIndex = oldIndex;
                    break;
                }
            }
            if (matchedOldIndex >= 0 && oldStates.has(matchedOldIndex)) {
                newStates.set(newIndex, oldStates.get(matchedOldIndex));
                matchedOldIndices.add(matchedOldIndex);
            }
        }

        const removedOldIndices = [...oldStates.keys()].filter(i => !matchedOldIndices.has(i));
        const centerOf = g => ({x: g.x + g.width / 2, y: g.y + g.height / 2});
        const nearestNewIndex = oldIndex => {
            if (newMonitors.length === 0)
                return -1;
            const g = oldGeometry.get(oldIndex);
            const c = g ? centerOf(g) : {x: 0, y: 0};
            let best = 0;
            let bestDist = Infinity;
            for (let i = 0; i < newMonitors.length; i++) {
                const nc = centerOf(newMonitors[i]);
                const dist = (nc.x - c.x) ** 2 + (nc.y - c.y) ** 2;
                if (dist < bestDist) {
                    bestDist = dist;
                    best = i;
                }
            }
            return best;
        };

        for (const oldIndex of removedOldIndices) {
            const state = oldStates.get(oldIndex);
            const survivorIndex = nearestNewIndex(oldIndex);
            const survivorState = survivorIndex >= 0 ? newStates.get(survivorIndex) : null;
            if (!state || !survivorState)
                continue;

            for (const slot of state.slots) {
                for (const win of slot.windows)
                    this._windowOwner.set(win.get_stable_sequence(), {monitorIndex: survivorIndex, slotId: slot.id});
                survivorState.slots.push(slot);

                if (slot.id === state.currentSlotId) {
                    for (const win of slot.windows) {
                        try {
                            if (win.get_workspace() !== this._canvasWorkspace)
                                win.change_workspace(this._canvasWorkspace);
                            win.move_to_monitor(survivorIndex);
                        } catch (e) {
                            logMsg(`Error migrating window from removed monitor: ${e}`);
                        }
                    }
                }
            }
        }

        for (const monitorIndex of [...this._indicators.keys()])
            this._destroyIndicator(monitorIndex);

        this._monitors = newStates;
        for (let i = 0; i < newMonitors.length; i++) {
            if (!this._monitors.has(i))
                this._monitors.set(i, this._createMonitorState());
            this._createIndicator(i);
        }

        this._snapshotMonitorGeometry();
    }

    // Safety net: if anything other than this extension ever moves the real active
    // workspace away from canvas (trackpad gesture, overview thumbnail strip, some
    // other tool), snap it straight back rather than trying to reinterpret it.
    _onActiveWorkspaceChanged() {
        if (this._switchingInProgress)
            return;
        const active = this._workspaceManager.get_active_workspace();
        if (active !== this._canvasWorkspace) {
            logMsg('Active workspace moved away from canvas externally - snapping back');
            this._canvasWorkspace.activate(global.get_current_time());
        }
    }

    _createIndicator(monitorIndex) {
        const indicator = new PanelIndicator(monitorIndex);
        Main.layoutManager.addChrome(indicator, {trackFullscreen: true});
        this._indicators.set(monitorIndex, indicator);
        this._updateIndicator(monitorIndex);
    }

    _destroyIndicator(monitorIndex) {
        const indicator = this._indicators.get(monitorIndex);
        if (indicator) {
            Main.layoutManager.removeChrome(indicator);
            indicator.destroy();
            this._indicators.delete(monitorIndex);
        }
    }

    _updateIndicator(monitorIndex) {
        const indicator = this._indicators.get(monitorIndex);
        const state = this._monitors.get(monitorIndex);
        if (!indicator || !state)
            return;
        const idx = state.slots.findIndex(s => s.id === state.currentSlotId);
        indicator.setState(idx, state.slots.length);
    }

    destroy() {
        if (this._keybindings) {
            this._keybindings.disable();
            this._keybindings = null;
        }

        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = null;
        }
        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = null;
        }
        if (this._activeWorkspaceChangedId) {
            this._workspaceManager.disconnect(this._activeWorkspaceChangedId);
            this._activeWorkspaceChangedId = null;
        }

        for (const [win, ids] of this._windowSignalIds) {
            try {
                if (ids.shownId)
                    win.disconnect(ids.shownId);
                if (ids.unmanagedId)
                    win.disconnect(ids.unmanagedId);
            } catch (e) {
                // Window may already be gone.
            }
        }
        this._windowSignalIds.clear();

        // Unpark everything onto a single real workspace so no window is left
        // invisible in a parking bin once the extension has no UI to reach it.
        const restoreWorkspace = this._workspaceManager.get_workspace_by_index(0);
        for (const state of this._monitors.values()) {
            for (const slot of state.slots) {
                for (const win of slot.windows) {
                    try {
                        if (win.get_workspace() !== restoreWorkspace)
                            win.change_workspace(restoreWorkspace);
                    } catch (e) {
                        logMsg(`Error restoring window on destroy: ${e}`);
                    }
                }
            }
        }

        for (const monitorIndex of [...this._indicators.keys()])
            this._destroyIndicator(monitorIndex);

        if (this._parkingPool) {
            this._parkingPool.destroyAll();
            this._parkingPool = null;
        }

        this._restoreDynamicWorkspaces();

        this._monitors.clear();
        this._windowOwner.clear();

        logMsg('destroyed');
    }
});

export default class SmartWorkspaceManagerExtension extends Extension {
    enable() {
        this._manager = new SmartWorkspaceManager(this);
        this._manager.enable();
    }

    disable() {
        if (this._manager) {
            this._manager.destroy();
            this._manager = null;
        }
    }
}
