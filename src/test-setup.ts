import '@testing-library/jest-dom/vitest';

// Suppress jsdom HTMLCanvasElement.getContext("2d" | "webgl2") unimplemented stderr noise
// for xterm.js and WebGL2 shader components while returning null so graceful fallbacks run.
if (typeof HTMLCanvasElement !== 'undefined') {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => null,
  });
}
