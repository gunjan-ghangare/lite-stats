// SPDX-License-Identifier: GPL-2.0-or-later

import Adw from 'gi://Adw?version=1';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=4.0';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const POSITIONS = [
    {id: 'left', label: 'Left'},
    {id: 'center', label: 'Center'},
    {id: 'right', label: 'Right'},
];

export default class LiteStatsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'utilities-system-monitor-symbolic',
        });
        window.add(page);

        const metrics = new Adw.PreferencesGroup({
            title: 'Top bar',
            description: 'Hidden readings stay out of the bar. The menu still shows them.',
        });
        page.add(metrics);
        metrics.add(this._switch(settings, 'show-cpu', 'CPU', 'Aggregate processor use'));
        metrics.add(this._switch(settings, 'show-memory', 'Memory', 'Used memory, total minus available'));
        metrics.add(this._switch(settings, 'show-network', 'Network', 'Download and upload rate'));

        const update = new Adw.PreferencesGroup({
            title: 'Update',
            description: 'One timer refreshes the bar. Disk and temperature update about every 10 seconds, and only while the menu is open.',
        });
        page.add(update);

        const interval = new Adw.SpinRow({
            title: 'Refresh interval',
            subtitle: 'Seconds between updates',
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 10,
                step_increment: 1,
                page_increment: 1,
                value: settings.get_int('refresh-interval'),
            }),
            digits: 0,
        });
        interval.connect('notify::value', () => {
            const next = clampInterval(interval.get_value());
            if (settings.get_int('refresh-interval') !== next)
                settings.set_int('refresh-interval', next);
        });
        update.add(interval);

        const place = new Adw.PreferencesGroup({
            title: 'Placement',
        });
        page.add(place);

        const model = new Gtk.StringList();
        for (let i = 0; i < POSITIONS.length; i++)
            model.append(POSITIONS[i].label);

        const current = POSITIONS.findIndex(item => item.id === settings.get_string('position'));
        const combo = new Adw.ComboRow({
            title: 'Position',
            subtitle: 'Which box of the top bar holds the indicator',
            model,
        });
        combo.selected = current >= 0 ? current : 2;
        combo.connect('notify::selected', () => {
            const index = combo.selected;
            if (index < 0 || index >= POSITIONS.length)
                return;
            const id = POSITIONS[index].id;
            if (settings.get_string('position') !== id)
                settings.set_string('position', id);
        });
        place.add(combo);
    }

    _switch(settings, key, title, subtitle) {
        const row = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }
}

function clampInterval(value) {
    const rounded = Math.round(value);
    if (rounded < 1)
        return 1;
    if (rounded > 10)
        return 10;
    return rounded;
}
