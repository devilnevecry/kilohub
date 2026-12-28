'use strict';
const { defineConfig, devices } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.js',
  workers: 1,
  timeout: 180000,
  expect: { timeout: 15000 },
  fullyParallel: false,
  retries: 2,
  use: {
    baseURL: 'http://127.0.0.1:4577',
    ...devices['Desktop Chrome'],
    headless: true,
    actionTimeout: 60000,
    navigationTimeout: 60000,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    ...(process.env.KILOHUB_CHROMIUM
      ? { launchOptions: { executablePath: process.env.KILOHUB_CHROMIUM }, video: 'off' }
      : { video: 'retain-on-failure' })
  },
  reporter: [['line'], ['html', { open: 'never' }]],
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } }
  ]
});