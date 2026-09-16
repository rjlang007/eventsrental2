function getCorsOriginConfig() {
  if (process.env.CORS_ORIGIN) {
    return process.env.CORS_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean);
  }

  return process.env.NODE_ENV === 'production' ? false : true;
}

function validateRequiredEnv(keys) {
  const missing = keys.filter((key) => !process.env[key] || !String(process.env[key]).trim());

  if (!missing.length) {
    return;
  }

  if (process.env.NODE_ENV !== 'production') {
    const defaults = {
      JWT_SECRET: 'dev-jwt-secret-change-me',
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/rental_system',
    };

    for (const key of missing) {
      if (defaults[key]) {
        process.env[key] = defaults[key];
      }
    }

    const stillMissing = keys.filter((key) => !process.env[key] || !String(process.env[key]).trim());
    if (stillMissing.length) {
      throw new Error(`Missing required environment variables: ${stillMissing.join(', ')}`);
    }
    return;
  }

  throw new Error(
    `Missing required environment variables: ${missing.join(', ')}. ` +
    'Set these variables in the hosting provider before starting the app; see .env.example.'
  );
}

module.exports = { getCorsOriginConfig, validateRequiredEnv };
