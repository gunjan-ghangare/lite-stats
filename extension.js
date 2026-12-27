// SPDX-License-Identifier: GPL-2.0-or-later
//
// Lite Stats — top-bar CPU, memory, and network for GNOME Shell 49, 50, and 51.
//
// Shell 51 removed the St `vertical` property (deprecated in 48). Layouts use
// Clutter.Orientation, which 49 already supports. disable() stays synchronous:
// Shell 51 throws if it returns a promise. Clicks are handled by PanelMenu
// itself (Clutter.ClickGesture on 51, the older button handler before that);
// this file does not use Clutter.ClickAction or Clutter.get_default_backend(),
// both of which are gone.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Sampler} from './sampler.js';
import {
    formatBytesLong,
    formatCpu,
    formatLoad,
    formatPair,
    formatRateLong,
    formatScaled,
    formatTemp,
    formatUptime,
} from './parsers.js';

const BAR_PX = 72;
const SLOW_US = 10 * GLib.USEC_PER_SEC;
const MAX_CORE_ROWS = 32;

export default class LiteStatsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._sampler = new Sampler();
        this._menuOpen = false;
        this._details = null;
        this._lastSlowUs = 0;
        this._openId = 0;
        this._settingsId = 0;
        this._timeoutId = 0;
        this._idleId = 0;
        this._indicator = null;
        this._fallback = null;
        this._coreBox = null;
        this._coreScroll = null;
        this._tickBusy = false;
        this._tickQueued = false;
        this._tickForceSlow = false;
        this._readSettings();
        this._buildIndicator();

        this._settingsId = this._settings.connect('changed', (_settings, key) => {
            this._onSettingsChanged(key);
        });
        this._restartTimeout();
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleId = 0;
            this._tick(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {
        if (this._timeoutId) {
            GLib.Source.remove(this._timeoutId);
            this._timeoutId = 0;
        }
        if (this._idleId) {
            GLib.Source.remove(this._idleId);
            this._idleId = 0;
        }
        if (this._settings && this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        this._settings = null;
        if (this._sampler) {
            this._sampler.destroy();
            this._sampler = null;
        }
        this._tickBusy = false;
        this._tickQueued = false;
        this._tickForceSlow = false;
        this._destroyIndicator();
        this._lastSlowUs = 0;
    }

    _readSettings() {
        this._showCpu = this._settings.get_boolean('show-cpu');
        this._showMem = this._settings.get_boolean('show-memory');
        this._showNet = this._settings.get_boolean('show-network');

        let seconds = this._settings.get_int('refresh-interval');
        if (seconds < 1)
            seconds = 1;
        else if (seconds > 10)
            seconds = 10;
        this._interval = seconds;

        const position = this._settings.get_string('position');
        this._position = position === 'left' || position === 'center' ? position : 'right';
    }

    _onSettingsChanged(key) {
        const previous = this._position;
        this._readSettings();
        if (key === 'position' && this._position !== previous) {
            this._destroyIndicator();
            this._buildIndicator();
            return;
        }
        if (key === 'refresh-interval')
            this._restartTimeout();
        if (key === 'show-cpu' || key === 'show-memory' || key === 'show-network') {
            this._applyVisibility();
            this._tick(false);
        }
    }

    _restartTimeout() {
        if (this._timeoutId) {
            GLib.Source.remove(this._timeoutId);
            this._timeoutId = 0;
        }
        const seconds = this._interval;
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._tick(false);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _buildIndicator() {
        this._indicator = new PanelMenu.Button(0.5, 'Lite Stats', false);

        const bar = new St.BoxLayout({
            style_class: 'lite-stats-bar',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._cpu = this._metric('CPU', formatCpu(null, true));
        this._mem = this._metric('MEM', formatScaled(null, 1024));
        this._down = this._metric('↓', formatScaled(null, 1000));
        this._up = this._metric('↑', formatScaled(null, 1000));
        this._fallback = new St.Label({
            text: 'Stats',
            style_class: 'lite-stats-key',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        bar.add_child(this._cpu.box);
        bar.add_child(this._mem.box);
        bar.add_child(this._down.box);
        bar.add_child(this._up.box);
        bar.add_child(this._fallback);
        this._indicator.add_child(bar);

        this._openId = this._indicator.menu.connect('open-state-changed', (_menu, open) => {
            this._menuOpen = open;
            if (!open)
                return;
            try {
                this._ensureMenu();
                this._tick(true);
            } catch (e) {
                console.error(`Lite Stats: ${e}`);
            }
        });

        const index = this._position === 'right' ? 0 : -1;
        Main.panel.addToStatusArea(this.uuid, this._indicator, index, this._position);
        this._applyVisibility();
    }

    _destroyIndicator() {
        this._menuOpen = false;
        if (this._indicator && this._openId) {
            this._indicator.menu.disconnect(this._openId);
            this._openId = 0;
        }
        // Destroy owned actors before the parent indicator so disable()
        // tears down every widget created in enable() / _ensureMenu().
        if (this._coreBox) {
            this._coreBox.destroy();
            this._coreBox = null;
        }
        if (this._coreScroll) {
            this._coreScroll.destroy();
            this._coreScroll = null;
        }
        if (this._details) {
            this._details.coreBox = null;
            this._details.coreScroll = null;
        }
        if (this._fallback) {
            this._fallback.destroy();
            this._fallback = null;
        }
        this._details = null;
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        this._cpu = null;
        this._mem = null;
        this._down = null;
        this._up = null;
    }

    _metric(key, placeholder) {
        const box = new St.BoxLayout({
            style_class: 'lite-stats-metric',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(new St.Label({
            text: key,
            style_class: 'lite-stats-key',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const value = new St.Label({
            text: placeholder,
            style_class: 'lite-stats-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(value);
        return {box, value};
    }

    _applyVisibility() {
        this._setVisible(this._cpu.box, this._showCpu);
        this._setVisible(this._mem.box, this._showMem);
        this._setVisible(this._down.box, this._showNet);
        this._setVisible(this._up.box, this._showNet);
        this._setVisible(this._fallback, !(this._showCpu || this._showMem || this._showNet));
    }

    _setVisible(actor, visible) {
        if (actor.visible !== visible)
            actor.visible = visible;
    }

    _tick(forceSlow) {
        if (!this._sampler || !this._indicator)
            return;
        if (this._tickBusy) {
            this._tickQueued = true;
            this._tickForceSlow = this._tickForceSlow || forceSlow;
            return;
        }
        this._refresh(forceSlow);
    }

    async _refresh(forceSlow) {
        const sampler = this._sampler;
        if (!sampler || !this._indicator)
            return;
        this._tickBusy = true;
        try {
            do {
                const force = forceSlow || this._tickForceSlow;
                this._tickQueued = false;
                this._tickForceSlow = false;
                forceSlow = false;

                const wantSlow = this._menuOpen;
                let diskTemp = false;
                if (wantSlow) {
                    const now = GLib.get_monotonic_time();
                    diskTemp = force || now - this._lastSlowUs >= SLOW_US;
                }
                const sample = await sampler.sample({
                    cpu: this._showCpu || this._menuOpen,
                    mem: this._showMem || this._menuOpen,
                    net: this._showNet || this._menuOpen,
                    slow: wantSlow,
                    diskTemp,
                });
                if (!this._alive(sampler))
                    return;
                if (this._showCpu || this._menuOpen)
                    this._paintCpu(sample.cpu);
                if (this._showMem || this._menuOpen)
                    this._paintMem(sample.mem);
                if (this._showNet || this._menuOpen)
                    this._paintNet(sample.net);
                if (this._menuOpen)
                    this._paintSlow(sample, diskTemp);
            } while (this._tickQueued && this._alive(sampler));
        } catch (e) {
            if (!isCancelled(e))
                console.error(`Lite Stats: ${e}`);
        } finally {
            if (this._sampler === sampler)
                this._tickBusy = false;
        }
    }

    _alive(sampler) {
        return this._sampler === sampler && this._indicator !== null &&
            !sampler.cancelled();
    }

    _paintCpu(sample) {
        const aggregate = sample ? sample.aggregate : null;
        if (this._showCpu)
            this._setText(this._cpu.value, formatCpu(aggregate, true));
        if (!this._menuOpen || !this._details)
            return;
        this._setText(this._details.cpu.value, formatCpu(aggregate, true));
        this._paintCores(sample ? sample.cores : []);
    }

    _paintMem(mem) {
        if (this._showMem)
            this._setText(this._mem.value, formatScaled(mem ? mem.memUsed : null, 1024));
        if (!this._menuOpen || !this._details || !mem)
            return;

        this._setText(this._details.memory.value, formatPair(mem.memUsed, mem.memTotal));
        setBar(this._details.memory.bar, portion(mem.memUsed, mem.memTotal));
        if (mem.swapTotal <= 0) {
            this._setText(this._details.swap.value, 'none');
            setBar(this._details.swap.bar, 0);
        } else {
            this._setText(this._details.swap.value, formatPair(mem.swapUsed, mem.swapTotal));
            setBar(this._details.swap.bar, portion(mem.swapUsed, mem.swapTotal));
        }
    }

    _paintNet(net) {
        if (!net)
            return;
        const down = net.valid ? net.down : null;
        const up = net.valid ? net.up : null;
        if (this._showNet) {
            this._setText(this._down.value, formatScaled(down, 1000));
            this._setText(this._up.value, formatScaled(up, 1000));
        }
        if (!this._menuOpen || !this._details)
            return;
        this._setText(this._details.down.value, formatRateLong(down));
        this._setText(this._details.up.value, formatRateLong(up));
        this._setText(this._details.rx.value, formatBytesLong(net.rx, 1000));
        this._setText(this._details.tx.value, formatBytesLong(net.tx, 1000));
    }

    _paintSlow(sample, diskTemp) {
        if (!this._details)
            return;
        this._setText(this._details.uptime.value, formatUptime(sample.uptime));
        this._setText(this._details.load.value, formatLoad(sample.load));

        if (!diskTemp)
            return;
        this._lastSlowUs = GLib.get_monotonic_time();

        const disk = sample.disk;
        if (disk) {
            this._setText(this._details.disk.value, formatPair(disk.used, disk.size));
            setBar(this._details.disk.bar, portion(disk.used, disk.size));
        } else {
            this._setText(this._details.disk.value, '—');
            setBar(this._details.disk.bar, 0);
        }
        this._setText(this._details.temp.value, formatTemp(sample.temp));
    }

    _ensureMenu() {
        if (this._details)
            return;

        const root = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'lite-stats-menu',
            x_expand: true,
        });
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'lite-stats-menu-item',
        });
        item.add_child(root);
        this._indicator.menu.addMenuItem(item);

        this._details = {root, cores: []};

        this._details.cpu = this._row('Processor', false);
        this._details.cpu.key.style_class = 'lite-stats-row-key lite-stats-key';
        root.add_child(this._details.cpu.box);

        this._coreBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'lite-stats-cores',
            x_expand: true,
        });
        this._details.coreBox = this._coreBox;
        this._coreScroll = new St.ScrollView({
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.NEVER,
            child: this._coreBox,
            visible: false,
        });
        this._details.coreScroll = this._coreScroll;
        root.add_child(this._coreScroll);

        this._details.memory = this._row('Memory', true);
        this._details.memory.box.add_style_class_name('lite-stats-gap');
        root.add_child(this._details.memory.box);
        this._details.swap = this._row('Swap', true);
        root.add_child(this._details.swap.box);

        root.add_child(new St.Label({
            text: 'Network',
            style_class: 'lite-stats-section',
            x_expand: true,
        }));
        this._details.down = this._row('Down', false);
        this._details.up = this._row('Up', false);
        this._details.rx = this._row('Received', false);
        this._details.tx = this._row('Sent', false);
        root.add_child(this._details.down.box);
        root.add_child(this._details.up.box);
        root.add_child(this._details.rx.box);
        root.add_child(this._details.tx.box);

        this._details.disk = this._row('Disk /', true);
        this._details.disk.box.add_style_class_name('lite-stats-gap');
        root.add_child(this._details.disk.box);

        root.add_child(new St.Label({
            text: 'System',
            style_class: 'lite-stats-section',
            x_expand: true,
        }));
        this._details.temp = this._row('Temperature', false);
        this._details.uptime = this._row('Uptime', false);
        this._details.load = this._row('Load', false);
        root.add_child(this._details.temp.box);
        root.add_child(this._details.uptime.box);
        root.add_child(this._details.load.box);
    }

    _row(label, withBar) {
        const box = new St.BoxLayout({
            style_class: 'lite-stats-row',
            x_expand: true,
        });
        const key = new St.Label({
            text: label,
            style_class: 'lite-stats-row-key',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(key);

        let bar = null;
        if (withBar) {
            bar = createBar();
            box.add_child(bar.track);
        }
        box.add_child(new St.Widget({x_expand: true}));
        const value = new St.Label({
            text: '—',
            style_class: 'lite-stats-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(value);
        return {box, key, value, bar};
    }

    _paintCores(cores) {
        const total = cores.length;
        const rowsNeeded = total > MAX_CORE_ROWS ? MAX_CORE_ROWS : total;
        const rows = this._details.cores;
        const box = this._coreBox;

        while (rows.length > rowsNeeded) {
            const row = rows.pop();
            row.box.destroy();
        }
        while (rows.length < rowsNeeded) {
            const row = this._row(`Core ${rows.length}`, true);
            row.box.add_style_class_name('lite-stats-core');
            box.add_child(row.box);
            rows.push(row);
        }

        const individual = total > MAX_CORE_ROWS ? MAX_CORE_ROWS - 1 : total;
        for (let i = 0; i < individual; i++)
            this._paintCore(rows[i], `Core ${i}`, cores[i]);
        if (total > MAX_CORE_ROWS) {
            let sum = 0;
            let counted = 0;
            for (let i = MAX_CORE_ROWS - 1; i < total; i++) {
                if (Number.isFinite(cores[i])) {
                    sum += cores[i];
                    counted++;
                }
            }
            this._paintCore(
                rows[MAX_CORE_ROWS - 1],
                `Other ${total - (MAX_CORE_ROWS - 1)}`,
                counted ? sum / counted : null);
        }

        const scroll = this._coreScroll;
        if (scroll.visible !== (rowsNeeded > 0))
            scroll.visible = rowsNeeded > 0;
        const many = rowsNeeded > 8;
        if (scroll._many !== many) {
            scroll._many = many;
            if (many)
                scroll.add_style_class_name('lite-stats-cores-many');
            else
                scroll.remove_style_class_name('lite-stats-cores-many');
            scroll.vscrollbar_policy = many
                ? St.PolicyType.AUTOMATIC
                : St.PolicyType.NEVER;
            scroll.clip_to_allocation = many;
        }
    }

    _paintCore(row, label, value) {
        this._setText(row.key, label);
        this._setText(row.value, formatCpu(value, true));
        setBar(row.bar, Number.isFinite(value) ? value : 0);
    }

    _setText(label, text) {
        if (label.text !== text)
            label.text = text;
    }
}

function isCancelled(error) {
    return Boolean(error && typeof error.matches === 'function' &&
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}

function createBar() {
    const fill = new St.Widget({
        style_class: 'lite-stats-fill',
        style: 'width: 0px;',
    });
    const track = new St.BoxLayout({
        style_class: 'lite-stats-track',
        y_align: Clutter.ActorAlign.CENTER,
    });
    track.add_child(fill);
    return {track, fill, px: 0, level: 'ok'};
}

function setBar(bar, percent) {
    const fraction = Number.isFinite(percent)
        ? Math.max(0, Math.min(100, percent)) / 100
        : 0;
    const px = Math.round(fraction * BAR_PX);
    const level = fraction >= 0.9 ? 'hot' : fraction >= 0.7 ? 'warn' : 'ok';
    if (bar.level !== level) {
        bar.level = level;
        bar.fill.style_class = level === 'ok'
            ? 'lite-stats-fill'
            : `lite-stats-fill lite-stats-fill-${level}`;
        bar.px = -1;
    }
    if (bar.px !== px) {
        bar.px = px;
        bar.fill.style = `width: ${px}px;`;
    }
}

function portion(used, total) {
    if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0)
        return 0;
    return Math.max(0, Math.min(100, (used / total) * 100));
}
