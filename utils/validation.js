function parsePositiveInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

function normalizeBearerToken(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^Bearer\s+/i.test(trimmed)) {
    return trimmed.replace(/^Bearer\s+/i, '').trim() || null;
  }
  return trimmed;
}

function isValidEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function sanitizeUploadFilename(filename, mimeType) {
  const safeName = (filename || 'upload').replace(/[\\/]+/g, '').replace(/\s+/g, '-');
  const extension = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'application/pdf': '.pdf',
  }[mimeType] || '';
  const base = safeName.replace(/\.[^./]+$/, '').replace(/[^a-zA-Z0-9-_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'upload';
  return `${base}${extension}`;
}

function containsDestructiveMigration(sql) {
  if (typeof sql !== 'string') return false;
  const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
  return /\b(drop\s+(table|database|schema|index|view|function|trigger)|truncate\s+table)\b/.test(normalized);
}

module.exports = {
  parsePositiveInteger,
  normalizeBearerToken,
  isValidEmail,
  sanitizeUploadFilename,
  containsDestructiveMigration,
};
