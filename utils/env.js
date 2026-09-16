function getCorsOriginConfig() {
  if (process.env.CORS_ORIGIN) {
    return process.env.CORS_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean);
  }

  return process.env.NODE_ENV === 'production' ? false : true;
}

function validateRequiredEnv(keys) {
  const missing = keys.filter((key) => !process.env[key] || !String(process.env[key]).trim());

  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
}

module.exports = { getCorsOriginConfig, validateRequiredEnv };
