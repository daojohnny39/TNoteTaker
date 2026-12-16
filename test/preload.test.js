'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

test('preload exposes every window.tnt method used in the renderer without runtime errors', () => {
  let exposedName = null;
  let exposedApi = null;
  const origLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'electron') {
      return {
        contextBridge: {
          exposeInMainWorld(name, api) {
            exposedName = name;
            exposedApi = api;
          },
        },
        ipcRenderer: {
          invoke: async () => ({}),
          on: () => {},
          sendSync: () => true,
        },
      };
    }
    return origLoad.apply(this, arguments);
  };
  try {
    const preloadPath = require.resolve('../src/preload.js');
    delete require.cache[preloadPath];
    require(preloadPath);
  } finally {
    Module._load = origLoad;
  }

  assert.equal(exposedName, 'tnt');
  assert.ok(exposedApi && typeof exposedApi === 'object');

  const rendererDir = path.join(__dirname, '..', 'src', 'renderer');
  for (const file of fs.readdirSync(rendererDir)) {
    if (!file.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(rendererDir, file), 'utf8');
    for (const match of src.matchAll(/window\.tnt\.([a-zA-Z0-9_]+)/g)) {
      const method = match[1];
      assert.equal(typeof exposedApi[method], 'function', `${file} calls missing window.tnt.${method}()`);
    }
  }
});
