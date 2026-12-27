// SPDX-License-Identifier: GPL-2.0-or-later
//
// Reads /proc and /sys directly. Gio.File.load_contents_async() is a read() of
// an existing file object — it does not spawn a process. Files, the text
// decoder, and the sample buffers are created once and reused on every tick.
// Pending reads share one Gio.Cancellable so disable() can drop them.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    byteRate,
    celsiusFromRaw,
    emptyCpuSample,
    isVirtualIface,
    parseLoadavg,
    parseMeminfo,
    parseNetDev,
    parseProcStat,
    parseUptime,
    cpuPercents,
    sumIfaces,
} from './parsers.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');

const MIN_DT_US = 250 * 1000;
const IFACE_CACHE_US = 60 * GLib.USEC_PER_SEC;

const CPU_HWMON_NAMES = {
    coretemp: true,
    k10temp: true,
    zenpower: true,
    k8temp: true,
    cpu_thermal: true,
    'cpu-thermal': true,
};

export class Sampler {
    constructor() {
        this._decoder = new TextDecoder('utf-8');
        this._cancellable = new Gio.Cancellable();
        this._statFile = Gio.File.new_for_path('/proc/stat');
        this._memFile = Gio.File.new_for_path('/proc/meminfo');
        this._netFile = Gio.File.new_for_path('/proc/net/dev');
        this._uptimeFile = Gio.File.new_for_path('/proc/uptime');
        this._loadFile = Gio.File.new_for_path('/proc/loadavg');
        this._root = Gio.File.new_for_path('/');

        this._cpu = emptyCpuSample();
        this._prevCpu = emptyCpuSample();
        this._cpuShown = {aggregate: null, cores: [], valid: false};
        this._cpuUs = 0;

        this._mem = {memUsed: 0, memTotal: 0, swapUsed: 0, swapTotal: 0, valid: false};

        this._ifaces = [];
        this._ifaceInclude = new Map();
        this._ifaceExpireUs = 0;
        this._totals = {rx: 0, tx: 0, n: 0};
        this._net = {down: null, up: null, rx: 0, tx: 0, valid: false};
        this._prevRx = null;
        this._prevTx = null;
        this._netUs = 0;

        this._disk = {used: 0, size: 0, valid: false};
        this._load = [0, 0, 0];
        this._tempFile = null;
        this._tempMissUs = 0;
    }

    destroy() {
        if (!this._cancellable)
            return;
        this._cancellable.cancel();
        this._cancellable = null;
    }

    cancelled() {
        return !this._cancellable || this._cancellable.is_cancelled();
    }

    /**
     * One refresh of the requested readings. Callers must not overlap samples.
     * @param {{cpu?: boolean, mem?: boolean, net?: boolean, slow?: boolean, diskTemp?: boolean}} want
     */
    async sample(want = {}) {
        const out = {
            cpu: null,
            mem: null,
            net: null,
            uptime: null,
            load: null,
            disk: null,
            temp: null,
        };
        if (this.cancelled())
            return out;
        if (want.cpu)
            out.cpu = await this.readCpu();
        if (this.cancelled())
            return out;
        if (want.mem)
            out.mem = await this.readMem();
        if (this.cancelled())
            return out;
        if (want.net)
            out.net = await this.readNet();
        if (this.cancelled())
            return out;
        if (want.slow) {
            out.uptime = await this.readUptime();
            if (this.cancelled())
                return out;
            out.load = await this.readLoad();
            if (this.cancelled())
                return out;
            if (want.diskTemp) {
                out.disk = this.readDisk();
                out.temp = await this.readTemp();
            }
        }
        return out;
    }

    async readCpu() {
        const text = await this._read(this._statFile);
        if (text === null || !parseProcStat(text, this._cpu))
            return this._cpuShown.valid ? this._cpuShown : null;

        const now = GLib.get_monotonic_time();
        if (this._cpuUs !== 0 && now - this._cpuUs >= MIN_DT_US) {
            cpuPercents(this._prevCpu, this._cpu, this._cpuShown);
            this._cpuShown.valid = true;
        }

        const swap = this._prevCpu;
        this._prevCpu = this._cpu;
        this._cpu = swap;
        this._cpuUs = now;
        return this._cpuShown.valid ? this._cpuShown : null;
    }

    async readMem() {
        const text = await this._read(this._memFile);
        if (text !== null && parseMeminfo(text, this._mem))
            this._mem.valid = true;
        return this._mem.valid ? this._mem : null;
    }

    async readNet() {
        const text = await this._read(this._netFile);
        if (text === null)
            return this._netUs !== 0 ? this._net : null;

        const now = GLib.get_monotonic_time();
        if (now >= this._ifaceExpireUs) {
            this._ifaceInclude.clear();
            this._ifaceExpireUs = now + IFACE_CACHE_US;
        }

        parseNetDev(text, this._ifaces);
        sumIfaces(this._ifaces, name => this._isPhysical(name), this._totals);
        if (this._totals.n === 0)
            sumIfaces(this._ifaces, name => !isVirtualIface(name), this._totals);
        const totals = this._totals;

        const dt = this._netUs === 0 ? 0 : (now - this._netUs) / GLib.USEC_PER_SEC;
        if (this._prevRx !== null && dt * GLib.USEC_PER_SEC >= MIN_DT_US) {
            this._net.down = byteRate(this._prevRx, totals.rx, dt);
            this._net.up = byteRate(this._prevTx, totals.tx, dt);
            this._net.valid = this._net.down !== null && this._net.up !== null;
        }
        this._net.rx = totals.rx;
        this._net.tx = totals.tx;
        this._prevRx = totals.rx;
        this._prevTx = totals.tx;
        this._netUs = now;
        return this._net;
    }

    async readUptime() {
        const text = await this._read(this._uptimeFile);
        return text === null ? null : parseUptime(text);
    }

    /** @returns {Promise<number[]|null>} 1, 5 and 15 minute load averages */
    async readLoad() {
        const text = await this._read(this._loadFile);
        if (text === null)
            return null;
        const parsed = parseLoadavg(text);
        if (!parsed)
            return null;
        this._load[0] = parsed[0];
        this._load[1] = parsed[1];
        this._load[2] = parsed[2];
        return this._load;
    }

    /** statfs of /. Call this at most every few seconds, and only while the menu is open. */
    readDisk() {
        try {
            const info = this._root.query_filesystem_info(
                'filesystem::size,filesystem::used,filesystem::free',
                null);
            const size = info.get_attribute_uint64('filesystem::size');
            let used;
            if (info.has_attribute('filesystem::used'))
                used = info.get_attribute_uint64('filesystem::used');
            else
                used = size - info.get_attribute_uint64('filesystem::free');
            if (size > 0 && used >= 0) {
                this._disk.used = used;
                this._disk.size = size;
                this._disk.valid = true;
            }
        } catch (e) {
            // Leave the previous sample in place. The menu shows "—" until one succeeds.
        }
        return this._disk.valid ? this._disk : null;
    }

    /**
     * Degrees Celsius, or null when no CPU sensor can be read.
     * The hwmon scan happens once; later calls only read the chosen file.
     */
    async readTemp() {
        const now = GLib.get_monotonic_time();
        if (!this._tempFile) {
            if (now < this._tempMissUs)
                return null;
            this._tempFile = await this._discoverTemp();
            if (!this._tempFile) {
                this._tempMissUs = now + IFACE_CACHE_US;
                return null;
            }
        }

        const text = await this._read(this._tempFile);
        if (text === null) {
            this._tempFile = null;
            return null;
        }
        return celsiusFromRaw(Number(text));
    }

    _isPhysical(name) {
        if (isVirtualIface(name))
            return false;
        const cached = this._ifaceInclude.get(name);
        if (cached !== undefined)
            return cached;
        let physical = false;
        try {
            physical = Gio.File.new_for_path(`/sys/class/net/${name}/device`).query_exists(null);
        } catch (e) {
            physical = false;
        }
        this._ifaceInclude.set(name, physical);
        return physical;
    }

    async _discoverTemp() {
        return await this._discoverHwmon() || await this._discoverThermalZone();
    }

    async _discoverHwmon() {
        const root = Gio.File.new_for_path('/sys/class/hwmon');
        const dirs = [];
        this._eachChild(root, dir => dirs.push(dir));
        let best = null;
        let bestRank = 100;
        for (let i = 0; i < dirs.length; i++) {
            if (this.cancelled())
                return null;
            const dir = dirs[i];
            const name = await this._readTrim(dir.get_child('name'));
            const trusted = CPU_HWMON_NAMES[name] === true;
            const picked = await this._pickHwmonInput(dir, trusted);
            if (!picked)
                continue;
            if (picked.rank < bestRank) {
                bestRank = picked.rank;
                best = picked.file;
            }
        }
        return best;
    }

    async _pickHwmonInput(dir, trusted) {
        let best = null;
        let bestRank = trusted ? 30 : 10;
        for (let n = 1; n <= 8; n++) {
            const file = dir.get_child(`temp${n}_input`);
            let exists = false;
            try {
                exists = file.query_exists(null);
            } catch (e) {
                exists = false;
            }
            if (!exists)
                continue;
            const label = (await this._readTrim(dir.get_child(`temp${n}_label`))).toLowerCase();
            let rank = 50;
            if (label.includes('tdie'))
                rank = 0;
            else if (label.includes('package'))
                rank = 1;
            else if (label.includes('tctl'))
                rank = 2;
            else if (label.includes('cpu'))
                rank = 3;
            else if (trusted)
                rank = 10 + n;
            if (rank < bestRank) {
                bestRank = rank;
                best = file;
            }
        }
        return best ? {file: best, rank: bestRank} : null;
    }

    async _discoverThermalZone() {
        const root = Gio.File.new_for_path('/sys/class/thermal');
        const dirs = [];
        this._eachChild(root, dir => dirs.push(dir));
        let best = null;
        let bestRank = 10;
        for (let i = 0; i < dirs.length; i++) {
            if (this.cancelled())
                return null;
            const dir = dirs[i];
            const dirname = dir.get_basename();
            if (!dirname || !dirname.startsWith('thermal_zone'))
                continue;
            const type = (await this._readTrim(dir.get_child('type'))).toLowerCase();
            let rank = 10;
            if (type.includes('pkg'))
                rank = 0;
            else if (type.includes('cpu'))
                rank = 1;
            if (rank >= bestRank)
                continue;
            const file = dir.get_child('temp');
            try {
                if (!file.query_exists(null))
                    continue;
            } catch (e) {
                continue;
            }
            bestRank = rank;
            best = file;
        }
        return best;
    }

    _eachChild(dir, visit) {
        let enumerator = null;
        try {
            enumerator = dir.enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null)))
                visit(enumerator.get_child(info));
        } catch (e) {
            // /sys may be missing a class directory; temperature is optional.
        } finally {
            try {
                enumerator?.close(null);
            } catch (e) {
                // already closed or never opened
            }
        }
    }

    async _readTrim(file) {
        const text = await this._read(file);
        return text ? text.trim() : '';
    }

    async _read(file) {
        const cancellable = this._cancellable;
        if (!file || !cancellable || cancellable.is_cancelled())
            return null;
        try {
            const [contents] = await file.load_contents_async(cancellable);
            if (!contents)
                return null;
            return this._decoder.decode(contents);
        } catch (e) {
            if (isCancelled(e))
                return null;
            return null;
        }
    }
}

function isCancelled(error) {
    return Boolean(error && typeof error.matches === 'function' &&
        error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}
