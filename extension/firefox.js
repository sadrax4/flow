// Firefox only, loaded before the other scripts: there `chrome.*` takes callbacks, and `browser.*` is the same API
// with the promises these scripts use.
globalThis.chrome = globalThis.browser;
