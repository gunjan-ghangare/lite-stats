import globals from 'globals';

// GJS and GNOME Shell inject these names. They are not ESM imports.
const gjsGlobals = {
    ARGV: 'readonly',
    Debugger: 'readonly',
    GIRepositoryGType: 'readonly',
    Global: 'readonly',
    console: 'readonly',
    global: 'readonly',
    imports: 'readonly',
    log: 'readonly',
    logError: 'readonly',
    pkg: 'readonly',
    print: 'readonly',
    printerr: 'readonly',
    window: 'readonly',
    TextDecoder: 'readonly',
    TextEncoder: 'readonly',
};

export default [
    {
        files: ['extension.js', 'prefs.js', 'sampler.js', 'parsers.js'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.es2022,
                ...gjsGlobals,
            },
        },
        rules: {
            'no-undef': 'error',
        },
    },
];
