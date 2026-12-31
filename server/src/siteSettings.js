export const DEFAULT_STAKING_LINK_CONFIG = {
  url: '/',
  label: 'Start Staking',
  visible: true
};

const BLOCKED_PROTOCOLS = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'blob:'
]);

export function normalizeStakingUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new Error('Target link URL is required');
  }
  if (trimmed.length > 2048) {
    throw new Error('Target link URL is too long (max 2048 characters)');
  }

  const lower = trimmed.toLowerCase();
  for (const blocked of BLOCKED_PROTOCOLS) {
    if (lower.startsWith(blocked)) {
      throw new Error('Unsupported URL protocol');
    }
  }

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      throw new Error('Protocol-relative URLs are not allowed; use https:// or a relative path like /');
    }
    return trimmed;
  }

  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('Please enter a valid URL (e.g. https://example.com or /dashboard)');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http://, https://, or relative / links are supported');
  }

  return parsed.toString();
}

export function ensureStakingLinkSchemaAndDefaults(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_settings (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const nowIso = new Date().toISOString();
  const insertIgnore = db.prepare(`
    INSERT OR IGNORE INTO site_settings (key, value, updated_at)
    VALUES (?, ?, ?)
  `);

  insertIgnore.run('start_staking_url', DEFAULT_STAKING_LINK_CONFIG.url, nowIso);
  insertIgnore.run('start_staking_label', DEFAULT_STAKING_LINK_CONFIG.label, nowIso);
  insertIgnore.run('start_staking_visible', DEFAULT_STAKING_LINK_CONFIG.visible ? '1' : '0', nowIso);
}

export function getStakingLinkConfig(db) {
  const rows = db.prepare(`
    SELECT key, value, updated_at
    FROM site_settings
    WHERE key IN ('start_staking_url', 'start_staking_label', 'start_staking_visible')
  `).all();

  const map = new Map(rows.map(r => [r.key, r]));
  const rawUrl = map.get('start_staking_url')?.value;
  let safeUrl = DEFAULT_STAKING_LINK_CONFIG.url;
  if (rawUrl) {
    try {
      safeUrl = normalizeStakingUrl(rawUrl);
    } catch {
      safeUrl = DEFAULT_STAKING_LINK_CONFIG.url;
    }
  }

  const rawLabel = String(map.get('start_staking_label')?.value ?? '').trim();
  const label = rawLabel || DEFAULT_STAKING_LINK_CONFIG.label;

  const rawVisible = map.get('start_staking_visible')?.value;
  const visible = rawVisible === undefined
    ? DEFAULT_STAKING_LINK_CONFIG.visible
    : rawVisible === '1' || rawVisible === 'true';

  const updatedAt =
    map.get('start_staking_url')?.updated_at ||
    map.get('start_staking_label')?.updated_at ||
    map.get('start_staking_visible')?.updated_at ||
    null;

  return {
    url: safeUrl,
    label,
    visible,
    updated_at: updatedAt
  };
}

export function saveStakingLinkConfig(db, payload = {}) {
  const current = getStakingLinkConfig(db);
  const rawUrl = payload.url !== undefined ? payload.url : current.url;
  const safeUrl = normalizeStakingUrl(rawUrl);

  const rawLabel = payload.label !== undefined ? String(payload.label ?? '').trim() : current.label;
  if (rawLabel.length > 60) {
    throw new Error('Button text must be 60 characters or fewer');
  }
  const safeLabel = rawLabel || DEFAULT_STAKING_LINK_CONFIG.label;

  const nextVisible = payload.visible !== undefined
    ? (payload.visible === true || payload.visible === 1 || payload.visible === '1' || payload.visible === 'true')
    : current.visible;

  const nowIso = new Date().toISOString();
  const upsert = db.prepare(`
    INSERT INTO site_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `);

  const tx = db.transaction(() => {
    upsert.run('start_staking_url', safeUrl, nowIso);
    upsert.run('start_staking_label', safeLabel, nowIso);
    upsert.run('start_staking_visible', nextVisible ? '1' : '0', nowIso);
  });
  tx();

  return getStakingLinkConfig(db);
}
