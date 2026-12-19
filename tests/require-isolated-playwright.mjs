// Playwright starts a fresh Chromium profile. On Windows this can count as a
// failed OS logon even with synthetic web data. Never silently skip the test.
if (process.platform === 'win32' || process.env.WSL_INTEROP || process.env.WSL_DISTRO_NAME) {
  throw new Error('Local Chromium launch blocked. Run this legacy test in a disposable Linux runner without Windows interop. Use test:unified:browser for the Windows Host.');
}
