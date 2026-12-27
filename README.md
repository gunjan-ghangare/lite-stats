# Lite Stats

Lightweight CPU, memory, and network monitor for the GNOME Shell top bar, in the spirit of menu-bar stats on macOS. It reads `/proc` and `/sys` directly and keeps a single timer.

Works with GNOME Shell **49, 50, and 51** (including 51 on Wayland).

UUID: `lite-stats@gunjan-ghangare.github.io`

## What it shows

The top bar shows aggregate CPU, used memory, and download/upload rate. Digits are monospace and padded to a fixed width, so the indicator does not jump sideways as the numbers change.

Click the indicator for a menu with:

- per-core CPU and a short bar (the first 31 cores get their own row; further cores are averaged into one “Other” row; more than 8 cores scroll)
- memory and swap, each with used / total
- network rate plus bytes received and sent since boot
- disk use of `/`
- CPU temperature, when a sensor is available
- uptime and the 1, 5, and 15 minute load averages

## How the numbers are computed

No `top`, `free`, or shell commands. Every reading is a direct file read. `/proc` and sensor files are loaded with `Gio.File.load_contents_async()` so the shell main loop is not blocked.

| Reading | Source | Meaning |
| --- | --- | --- |
| CPU | `/proc/stat` deltas | `(busy / total)` since the previous sample. Idle includes `iowait`. `guest` is not added again, because the kernel already counts it inside `user`. |
| Memory | `/proc/meminfo` | `MemTotal - MemAvailable`, shown in binary units (KiB, MiB, GiB). |
| Swap | `/proc/meminfo` | `SwapTotal - SwapFree`. |
| Network | `/proc/net/dev` | Bytes per second on hardware interfaces. `lo`, bridges, veth, tunnels, and other virtual names are left out. An interface also has to have a `/sys/class/net/<name>/device` link; if none do, names that are not virtual are used instead. Rates use decimal units (KB, MB). Totals are since boot. |
| Disk | Gio filesystem info for `/` | `statfs` of the root filesystem. Not a directory walk. |
| Temperature | `/sys/class/hwmon` or `/sys/class/thermal` | Prefers `coretemp`, `k10temp`, `zenpower`, and package / Tdie sensors. Values are millidegrees. |
| Uptime, load | `/proc/uptime`, `/proc/loadavg` | |

The first CPU and network sample is only a baseline, so those two readings appear after one refresh interval. Memory does not need a baseline and shows up immediately.

## Why it stays light

- One `GLib` timeout drives every update. It is removed in `disable()`.
- File reads are asynchronous and share one `Gio.Cancellable`. Overlapping ticks are skipped, and `disable()` cancels any read still in flight.
- `Gio.File` objects, the text decoder, and the sample buffers are created once and reused.
- Label text is written only when the string changed. Bars are resized only when the rounded percent changes.
- Per-core rows are created when the core count changes, not on every tick. The menu itself is built the first time it opens.
- Disk and temperature are read about every 10 seconds, and only while the menu is open. Temperature discovery runs once.
- `disable()` drops the timeout, the idle source, the settings signal, the menu signal, owned widgets, and the panel indicator.

## Preferences

Open Settings → Extensions → Lite Stats, or:

```sh
gnome-extensions prefs lite-stats@gunjan-ghangare.github.io
```

- Show or hide CPU, memory, and network in the bar (the menu still has them)
- Refresh interval, 1–10 seconds, default 2
- Position: left, center, or right

## Install

Requires GNOME Shell 49 or newer and `glib-compile-schemas` (GLib). The install does not use `zip` or `msgfmt`.

```sh
make install
gnome-extensions enable lite-stats@gunjan-ghangare.github.io
```

On Wayland, log out and back in. Shell will not pick up a new extension until the next session.

The files land in:

```text
~/.local/share/gnome-shell/extensions/lite-stats@gunjan-ghangare.github.io/
```

Remove it with `make uninstall` (disable it first, or log out afterwards).

`make pack` builds `lite-stats.zip` with Python’s `zipfile` module, for [extensions.gnome.org](https://extensions.gnome.org/). The zip has `metadata.json` at the root and does not include a precompiled schema.

## Check

```sh
make check
```

This parses every extension module with `node --check`, runs ESLint `no-undef` (GJS and GNOME Shell globals are allowed; run `npm install` once so the local ESLint is available), runs the parser tests (including a live `/proc` sample when Linux procfs is available), and compiles the GSettings schema with `glib-compile-schemas --strict`.

## Shell compatibility

GNOME Shell 51 removed the `vertical` property on St widgets. This extension sets `Clutter.Orientation` instead, which Shell 49 and 50 already use. `disable()` is synchronous, because Shell 51 rejects an async `disable()`. It does not call `Clutter.get_default_backend()` or `Clutter.ClickAction()`, which are gone in 51 and 49 respectively. The panel button’s own click handler opens the menu.

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).
