import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
    byteRate,
    celsiusFromRaw,
    cpuPercents,
    emptyCpuSample,
    formatBytesLong,
    formatCpu,
    formatLoad,
    formatPair,
    formatRateLong,
    formatScaled,
    formatTemp,
    formatUptime,
    isVirtualIface,
    parseLoadavg,
    parseMeminfo,
    parseNetDev,
    parseProcStat,
    parseUptime,
    sumIfaces,
} from '../parsers.js';

const STAT_A = [
    'cpu  100 0 50 700 150 0 0 0 0 0',
    'cpu0 40 0 20 300 40 0 0 0 0 0',
    'cpu1 60 0 30 400 110 0 0 0 0 0',
    'intr 1',
].join('\n');

const STAT_B = [
    'cpu  200 0 100 800 150 0 0 0 0 0',
    'cpu0 90 0 40 340 40 0 0 0 0 0',
    'cpu1 110 0 60 460 110 0 0 0 0 0',
    'intr 2',
].join('\n');

test('proc stat ignores guest and counts iowait as idle', () => {
    const sample = emptyCpuSample();
    assert.equal(parseProcStat('cpu  10 0 0 10 0 0 0 0 100 0\n', sample), true);
    assert.equal(sample.total, 20);
    assert.equal(sample.idle, 10);

    const idle = emptyCpuSample();
    assert.equal(parseProcStat('cpu  0 0 0 10 10 0 0 0\ncpu0 0 0 0 5 5 0 0 0\n', idle), true);
    assert.equal(idle.total, 20);
    assert.equal(idle.idle, 20);
    assert.equal(idle.coreCount, 1);
});

test('cpu percentage comes from deltas, not absolute counters', () => {
    const prev = emptyCpuSample();
    const curr = emptyCpuSample();
    assert.equal(parseProcStat(STAT_A, prev), true);
    assert.equal(parseProcStat(STAT_B, curr), true);

    const out = {aggregate: null, cores: []};
    cpuPercents(prev, curr, out);
    assert.equal(out.aggregate, 60);
    assert.equal(out.cores.length, 2);
    // cpu0: 400/340 -> 510/380, busy 70 of 110
    assert.ok(Math.abs(out.cores[0] - (70 / 110) * 100) < 1e-9);
    // cpu1: 600/510 -> 740/570, busy 80 of 140
    assert.ok(Math.abs(out.cores[1] - (80 / 140) * 100) < 1e-9);
});

test('a zero counter delta does not report a fake percentage', () => {
    const sample = emptyCpuSample();
    parseProcStat(STAT_A, sample);
    const out = {aggregate: null, cores: []};
    cpuPercents(sample, sample, out);
    assert.equal(out.aggregate, null);
    assert.equal(out.cores[0], null);
});

test('memory used is MemTotal minus MemAvailable, in bytes', () => {
    const text = [
        'MemTotal:       8000000 kB',
        'MemFree:        1000000 kB',
        'MemAvailable:   3000000 kB',
        'SwapTotal:      2000000 kB',
        'SwapFree:       1500000 kB',
        'Cached:         4000000 kB',
    ].join('\n');
    const out = {};
    assert.equal(parseMeminfo(text, out), true);
    assert.equal(out.memTotal, 8000000 * 1024);
    assert.equal(out.memUsed, 5000000 * 1024);
    assert.equal(out.swapTotal, 2000000 * 1024);
    assert.equal(out.swapUsed, 500000 * 1024);
});

test('memory parse fails closed when MemAvailable is missing', () => {
    const out = {memUsed: 1};
    assert.equal(parseMeminfo('MemTotal: 10 kB\n', out), false);
    assert.equal(out.memUsed, 1);
});

test('network totals skip lo and virtual interfaces', () => {
    const text = [
        'Inter-|   Receive                                                |  Transmit',
        ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
        '    lo: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0',
        '  eth0: 5000 1 0 0 0 0 0 0 8000 2 0 0 0 0 0 0',
        'docker0: 9000 0 0 0 0 0 0 0 100 0 0 0 0 0 0 0',
        '   br0: 50 0 0 0 0 0 0 0 50 0 0 0 0 0 0 0',
        ' wlan0: 250 0 0 0 0 0 0 0 25 0 0 0 0 0 0 0',
    ].join('\n');
    const ifaces = [];
    parseNetDev(text, ifaces);
    assert.deepEqual(ifaces.map(iface => iface.name), ['lo', 'eth0', 'docker0', 'br0', 'wlan0']);

    const totals = sumIfaces(ifaces, name => !isVirtualIface(name));
    assert.equal(totals.n, 2);
    assert.equal(totals.rx, 5250);
    assert.equal(totals.tx, 8025);

    parseNetDev(text, ifaces);
    assert.equal(ifaces.length, 5);
    assert.equal(ifaces[1].rx, 5000);
});

test('virtual interface names', () => {
    for (const name of ['lo', 'docker0', 'veth12ab', 'br0', 'br-lan', 'virbr0', 'tun0', 'wg0', 'tailscale0', '../x'])
        assert.equal(isVirtualIface(name), true, name);
    for (const name of ['eth0', 'enp0s3', 'wlan0', 'wlp2s0', 'ens1'])
        assert.equal(isVirtualIface(name), false, name);
});

test('byte rate rejects a counter reset', () => {
    assert.equal(byteRate(1000, 2500, 2), 750);
    assert.equal(byteRate(2500, 1000, 2), null);
    assert.equal(byteRate(null, 1000, 2), null);
    assert.equal(byteRate(0, 0, 1), 0);
});

test('bar strings keep a constant width', () => {
    for (const value of [null, undefined, NaN, -1, 0, 0.4, 5, 12, 99.4, 99.6, 100, 140]) {
        const text = formatCpu(value, true);
        assert.equal(text.length, 4, `cpu ${value} -> ${text}`);
    }
    assert.equal(formatCpu(null, true), ' ---');
    assert.equal(formatCpu(12.2, true), ' 12%');
    assert.equal(formatCpu(100, true), '100%');
    assert.equal(formatCpu(12, false), '12%');

    const magnitudes = [0, 1, 9.9, 10, 99.94, 100, 512, 999, 1000, 1500, 1e6, 1e9, 1e12, 1e15, 1e18];
    for (const bytes of magnitudes) {
        for (const base of [1000, 1024]) {
            const text = formatScaled(bytes, base);
            assert.equal(text.length, 5, `${bytes} base ${base} -> '${text}'`);
        }
    }
    assert.equal(formatScaled(null, 1000), '   --');
    assert.equal(formatScaled(8.4 * 1024 ** 3, 1024), ' 8.4G');
    assert.equal(formatScaled(1.2e6, 1000), ' 1.2M');
});

test('long formats and uptime', () => {
    assert.equal(formatBytesLong(1536, 1024), '1.50 KiB');
    assert.equal(formatBytesLong(5e9, 1000), '5.00 GB');
    assert.equal(formatRateLong(1500), '1.50 KB/s');
    assert.equal(formatRateLong(null), '—');
    assert.equal(formatPair(1024 ** 3, 2 * 1024 ** 3), '1.00 GiB / 2.00 GiB');
    assert.equal(formatUptime(45), '45s');
    assert.equal(formatUptime(125), '2m');
    assert.equal(formatUptime(3700), '1h 1m');
    assert.equal(formatUptime(90000), '1d 1h');
    assert.equal(formatLoad([0.5, 0.25, 0.125]), '0.50  0.25  0.13');
    assert.equal(formatTemp(48.4), '48°C');
    assert.equal(formatTemp(null), '—');
    assert.equal(celsiusFromRaw(45100), 45.1);
    assert.equal(celsiusFromRaw(200000), null);
    assert.equal(parseUptime('12345.67 99.0\n'), 12345.67);
    assert.deepEqual(parseLoadavg('0.15 0.10 0.05 1/234 5678\n'), [0.15, 0.1, 0.05]);
});

test('live /proc files parse into a sane range', async () => {
    let statText;
    let memText;
    let netText;
    try {
        statText = readFileSync('/proc/stat', 'utf8');
        memText = readFileSync('/proc/meminfo', 'utf8');
        netText = readFileSync('/proc/net/dev', 'utf8');
    } catch {
        return;
    }

    const first = emptyCpuSample();
    const second = emptyCpuSample();
    assert.equal(parseProcStat(statText, first), true);
    assert.ok(first.total > 0);
    assert.ok(first.idle >= 0 && first.idle <= first.total);
    assert.ok(first.coreCount >= 1);

    const mem = {};
    assert.equal(parseMeminfo(memText, mem), true);
    assert.ok(mem.memTotal > 0);
    assert.ok(mem.memUsed >= 0 && mem.memUsed <= mem.memTotal);
    assert.ok(mem.swapUsed >= 0 && mem.swapUsed <= mem.swapTotal);

    const ifaces = [];
    parseNetDev(netText, ifaces);
    assert.ok(ifaces.length >= 1);
    const physical = sumIfaces(ifaces, name => !isVirtualIface(name));
    assert.ok(physical.rx >= 0 && physical.tx >= 0);

    await new Promise(resolve => {
        setTimeout(resolve, 200);
    });
    parseProcStat(readFileSync('/proc/stat', 'utf8'), second);
    const out = {aggregate: null, cores: []};
    cpuPercents(first, second, out);
    assert.ok(out.aggregate === null || (out.aggregate >= 0 && out.aggregate <= 100));
    for (let i = 0; i < out.cores.length; i++) {
        const value = out.cores[i];
        assert.ok(value === null || (value >= 0 && value <= 100));
    }
});
