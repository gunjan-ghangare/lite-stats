UUID := lite-stats@gunjan-ghangare.github.io
SCHEMA := org.gnome.shell.extensions.lite-stats
EXT_DIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
JS := extension.js prefs.js parsers.js sampler.js

.PHONY: install uninstall check pack clean

# Copy into the per-user extensions directory and compile schemas there.
# Does not need zip or msgfmt. GNOME Shell on Wayland loads new extensions
# at the next login.
install:
	mkdir -p $(EXT_DIR)/schemas
	cp metadata.json $(JS) stylesheet.css $(EXT_DIR)/
	cp schemas/$(SCHEMA).gschema.xml $(EXT_DIR)/schemas/
	glib-compile-schemas --strict $(EXT_DIR)/schemas/
	@echo "Installed to $(EXT_DIR)"
	@echo "Enable: gnome-extensions enable $(UUID)"
	@echo "On Wayland, log out and back in so the shell notices it."

uninstall:
	rm -rf $(EXT_DIR)

check:
	@set -e; for f in $(JS); do node --check "$$f"; done
	npx --no-install eslint $(JS)
	node --test
	rm -rf /tmp/lite-stats-schemas
	mkdir -p /tmp/lite-stats-schemas
	cp schemas/$(SCHEMA).gschema.xml /tmp/lite-stats-schemas/
	glib-compile-schemas --strict /tmp/lite-stats-schemas
	rm -rf /tmp/lite-stats-schemas

pack: check
	python3 pack.py

clean:
	rm -f lite-stats.zip
	rm -rf schemas/gschemas.compiled
