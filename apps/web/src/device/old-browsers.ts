// Small gaps of browsers we still want to run in, filled before anything else starts.
// TVs often stay on the Chromium they were sold with, and Preact needs this one.
if (typeof queueMicrotask !== 'function')
  Object.assign(window, { queueMicrotask: (f: () => void) => void Promise.resolve().then(f) });

export {};
