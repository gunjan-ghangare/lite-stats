// SPDX-License-Identifier: GPL-2.0-or-later
//
// Pure parsers and formatters. No Gio, no actors, no allocation of widgets.
// CPU math follows the kernel /proc/stat definition used by htop:
//   total = user + nice + system + idle + iowait + irq + softirq + steal
//   idle  = idle + iowait
//   use%  = (delta total - delta idle) / delta total
// guest and guest_nice are already included in user and nice, so they are ignored.

const IEC_SHORT = ['B', 'K', 'M', 'G', 'T', 'P'];
const SI_SHORT = ['B', 'K', 'M', 'G', 'T', 'P'];
const IEC_LONG = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
const SI_LONG = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

const VIRTUAL_PREFIXES = [
    'docker', 'veth', 'virbr', 'vnet', 'vmnet', 'vboxnet',
    'dummy', 'ifb', 'cali', 'flannel', 'cni', 'kube',
    'podman', 'wg', 'tailscale', 'zt', 'nm-',
];

export function emptyCpuSample() {
    return {
        total: 0,
        idle: 0,
        cores: [],
        coreCount: 0,
    };
}

/**
 * Parse /proc/stat into `sample`, reusing `sample.cores[i]` objects.
 * @returns {boolean} false when the aggregate `cpu` line is missing
 */
export function parseProcStat(text, sample) {
    let cores = 0;
    let sawAggregate = false;
    const lines = text.split('\n');

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.startsWith('cpu')) {
            if (sawAggregate)
                break;
            continue;
        }

        const parts = line.trim().split(/\s+/);
        const name = parts[0];
        let total = 0;
        let idle = 0;
        const last = Math.min(parts.length, 9);
        for (let f = 1; f < last; f++) {
            const value = Number(parts[f]);
            if (!Number.isFinite(value))
                continue;
            total += value;
            // indexes: 1 user, 2 nice, 3 system, 4 idle, 5 iowait, 6 irq, 7 softirq, 8 steal
            if (f === 4 || f === 5)
                idle += value;
        }

        if (name === 'cpu') {
            sample.total = total;
            sample.idle = idle;
            sawAggregate = true;
        } else if (/^cpu\d+$/.test(name)) {
            let core = sample.cores[cores];
            if (!core) {
                core = {total: 0, idle: 0};
                sample.cores[cores] = core;
            }
            core.total = total;
            core.idle = idle;
            cores++;
        }
    }

    sample.coreCount = cores;
    return sawAggregate;
}

function percent(prevTotal, prevIdle, total, idle) {
    const dTotal = total - prevTotal;
    const dIdle = idle - prevIdle;
    if (dTotal <= 0)
        return null;
    let used = dTotal - dIdle;
    if (used < 0)
        used = 0;
    else if (used > dTotal)
        used = dTotal;
    return (used / dTotal) * 100;
}

/** Write aggregate and per-core percentages into `out`. */
export function cpuPercents(prev, curr, out) {
    out.aggregate = percent(prev.total, prev.idle, curr.total, curr.idle);
    const n = Math.min(prev.coreCount, curr.coreCount);
    out.cores.length = n;
    for (let i = 0; i < n; i++) {
        const before = prev.cores[i];
        const after = curr.cores[i];
        out.cores[i] = before && after
            ? percent(before.total, before.idle, after.total, after.idle)
            : null;
    }
    return out;
}

/**
 * Parse /proc/meminfo. Values in the file are KiB; results are bytes.
 * Used memory is MemTotal - MemAvailable (includes cache the kernel can reclaim
 * only in the "available" sense — MemAvailable is what "free" would hide).
 * @returns {boolean}
 */
export function parseMeminfo(text, out) {
    let memTotal = -1;
    let memAvail = -1;
    let swapTotal = -1;
    let swapFree = -1;
    const lines = text.split('\n');

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let value = -1;
        if (line.startsWith('MemTotal:'))
            value = memTotal = kib(line);
        else if (line.startsWith('MemAvailable:'))
            value = memAvail = kib(line);
        else if (line.startsWith('SwapTotal:'))
            value = swapTotal = kib(line);
        else if (line.startsWith('SwapFree:'))
            value = swapFree = kib(line);
        if (value === null)
            return false;
    }

    if (memTotal < 0 || memAvail < 0)
        return false;

    const swapUsedKb = swapTotal < 0
        ? 0
        : Math.max(0, swapTotal - Math.max(0, swapFree));

    out.memUsed = Math.max(0, memTotal - memAvail) * 1024;
    out.memTotal = memTotal * 1024;
    out.swapUsed = swapUsedKb * 1024;
    out.swapTotal = Math.max(0, swapTotal) * 1024;
    return true;
}

function kib(line) {
    const colon = line.indexOf(':');
    if (colon < 0)
        return null;
    const value = parseInt(line.slice(colon + 1), 10);
    return Number.isFinite(value) ? value : null;
}

/** Parse /proc/net/dev into `into`, reusing slot objects. Includes every iface. */
export function parseNetDev(text, into) {
    let count = 0;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const colon = line.indexOf(':');
        if (colon < 0)
            continue;
        const name = line.slice(0, colon).trim();
        if (!name)
            continue;
        const fields = line.slice(colon + 1).trim().split(/\s+/);
        if (fields.length < 9)
            continue;
        const rx = Number(fields[0]);
        const tx = Number(fields[8]);
        if (!Number.isFinite(rx) || !Number.isFinite(tx))
            continue;

        let slot = into[count];
        if (!slot) {
            slot = {name: '', rx: 0, tx: 0};
            into[count] = slot;
        }
        slot.name = name;
        slot.rx = rx;
        slot.tx = tx;
        count++;
    }
    into.length = count;
    return into;
}

/** lo, bridges, veth, tunnels, and other names that are not a hardware NIC. */
export function isVirtualIface(name) {
    if (name === 'lo')
        return true;
    if (!/^[A-Za-z0-9_.:-]{1,15}$/.test(name))
        return true;
    if (/^(br\d|br-|tun\d|tap\d|gre\d|sit\d|ip6tnl)/.test(name))
        return true;
    for (let i = 0; i < VIRTUAL_PREFIXES.length; i++) {
        if (name.startsWith(VIRTUAL_PREFIXES[i]))
            return true;
    }
    return false;
}

export function sumIfaces(ifaces, include, out = null) {
    const totals = out || {rx: 0, tx: 0, n: 0};
    totals.rx = 0;
    totals.tx = 0;
    totals.n = 0;
    for (let i = 0; i < ifaces.length; i++) {
        const iface = ifaces[i];
        if (!include(iface.name))
            continue;
        totals.rx += iface.rx;
        totals.tx += iface.tx;
        totals.n++;
    }
    return totals;
}

/** Byte rate. Null when the counter went backwards or the interval is unusable. */
export function byteRate(prev, curr, dtSeconds) {
    if (prev === null || prev === undefined || curr === null || curr === undefined)
        return null;
    if (!(dtSeconds > 0) || !Number.isFinite(prev) || !Number.isFinite(curr))
        return null;
    const delta = curr - prev;
    if (delta < 0)
        return null;
    return delta / dtSeconds;
}

export function parseUptime(text) {
    const space = text.indexOf(' ');
    const raw = space < 0 ? text.trim() : text.slice(0, space);
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

export function parseLoadavg(text) {
    const parts = text.trim().split(/\s+/);
    if (parts.length < 3)
        return null;
    const one = Number(parts[0]);
    const five = Number(parts[1]);
    const fifteen = Number(parts[2]);
    if (!Number.isFinite(one) || !Number.isFinite(five) || !Number.isFinite(fifteen))
        return null;
    return [one, five, fifteen];
}

/** hwmon and thermal_zone `temp` files are millidegrees Celsius. */
export function celsiusFromRaw(raw) {
    if (!Number.isFinite(raw))
        return null;
    const celsius = raw / 1000;
    if (celsius < -20 || celsius > 150)
        return null;
    return celsius;
}

/** Fixed 4-character bar text: " ---", "  0%", " 12%", "100%". */
export function formatCpu(value, compact) {
    if (!Number.isFinite(value))
        return compact ? ' ---' : '—';
    const rounded = Math.max(0, Math.min(100, Math.round(value)));
    if (!compact)
        return `${rounded}%`;
    if (rounded >= 100)
        return '100%';
    return `${String(rounded).padStart(3, ' ')}%`;
}

/**
 * Fixed 5-character bar text, e.g. " 1.2M" or " 512K".
 * `base` 1024 for memory (binary) and 1000 for network rates (decimal).
 */
export function formatScaled(bytes, base) {
    if (!Number.isFinite(bytes) || bytes < 0)
        return '   --';
    const units = base === 1024 ? IEC_SHORT : SI_SHORT;
    let value = bytes;
    let unit = 0;
    while (value >= base && unit < units.length - 1) {
        value /= base;
        unit++;
    }

    let digits;
    if (value >= 100)
        digits = Math.round(value).toString();
    else
        digits = value.toFixed(1);
    if (digits.length > 4)
        digits = Math.min(9999, Math.round(value)).toString();
    if (digits.length > 4)
        digits = '9999';
    return digits.padStart(4, ' ') + units[unit];
}

export function formatBytesLong(bytes, base) {
    if (!Number.isFinite(bytes) || bytes < 0)
        return '—';
    const units = base === 1024 ? IEC_LONG : SI_LONG;
    let value = bytes;
    let unit = 0;
    while (value >= base && unit < units.length - 1) {
        value /= base;
        unit++;
    }
    let digits;
    if (unit === 0 || value >= 100)
        digits = 0;
    else if (value >= 10)
        digits = 1;
    else
        digits = 2;
    return `${value.toFixed(digits)} ${units[unit]}`;
}

export function formatRateLong(bytesPerSec) {
    if (bytesPerSec === null || bytesPerSec === undefined || !Number.isFinite(bytesPerSec) || bytesPerSec < 0)
        return '—';
    return `${formatBytesLong(bytesPerSec, 1000)}/s`;
}

export function formatUptime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0)
        return '—';
    const whole = Math.floor(seconds);
    if (whole < 60)
        return `${whole}s`;
    const days = Math.floor(whole / 86400);
    const hours = Math.floor((whole % 86400) / 3600);
    const minutes = Math.floor((whole % 3600) / 60);
    if (days > 0)
        return `${days}d ${hours}h`;
    if (hours > 0)
        return `${hours}h ${minutes}m`;
    return `${minutes}m`;
}

export function formatLoad(parts) {
    if (!parts)
        return '—';
    return `${parts[0].toFixed(2)}  ${parts[1].toFixed(2)}  ${parts[2].toFixed(2)}`;
}

export function formatTemp(celsius) {
    if (!Number.isFinite(celsius))
        return '—';
    return `${Math.round(celsius)}°C`;
}

export function formatPair(used, total) {
    if (!Number.isFinite(used) || !Number.isFinite(total) || total < 0)
        return '—';
    return `${formatBytesLong(used, 1024)} / ${formatBytesLong(total, 1024)}`;
}
