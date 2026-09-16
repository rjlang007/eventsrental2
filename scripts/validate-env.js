#!/usr/bin/env node
require('dotenv').config();

const REQUIRED = [
  'DATABASE_URL',
  'JWT_SECRET',
  'PORT',
];

const PRODUCTION_ONLY = ['CORS_ORIGIN', 'APP_URL'];

const missing = REQUIRED.filter((key) => !process.env[key] || !String(process.env[key]).trim());
const productionWarnings = [];

if (process.env.NODE_ENV === 'production') {
  for (const key of PRODUCTION_ONLY) {
    if (!process.env[key] || !String(process.env[key]).trim()) {
      productionWarnings.push(`${key} is not configured for production`);
    }
  }
}

if (missing.length || productionWarnings.length) {
  console.error('[env] Configuration issues detected:');
  if (missing.length) {
    console.error(`  Missing required: ${missing.join(', ')}`);
  }
  if (productionWarnings.length) {
    console.error(`  Production warnings: ${productionWarnings.join('; ')}`);
  }
  process.exit(1);
}

console.log('[env] Environment looks valid for startup.');
