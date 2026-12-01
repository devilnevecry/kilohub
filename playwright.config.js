'use strict';
const { defineConfig, devices } = require('@playwright/test');

// All specs share one isolated fake-kilo server (tests/test-server.js).
// Running them in parallel would fight over the same test HOME and port.
module.exports = defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.js',
  workers: 1,
  timeout: 60000,
  use: {
    baseURL: 'http://127.0.0.1:4577',
    ...devices['Desktop Chrome'],
    headless: true
  }
});
