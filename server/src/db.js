import Database from 'better-sqlite3';
import { DB_FILE, INITIAL_BALANCE } from './config.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { spotMarketsSeed } from './spot/marketsSeed.js';
import { DEFAULT_MARKETS } from './market/defaultMarkets.js';
import { ensurePromotionsSchemaAndDefaults } from './promotions/defaults.js';
import { ensureVerificationSchemaAndDefaults } from './verifications/settings.js';

const dbDir = path.dirname(DB_FILE);
if (dbDir && !fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

function getDiskSpaceInfo(targetPath) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(targetPath);
      const bsize = Number(stat.bsize || stat.frsize || 4096);
      const freeBytes = Number(stat.bavail ?? stat.bfree ?? 0) * bsize;
      const totalBytes = Number(stat.blocks ?? 0) * bsize;
      return { freeBytes, totalBytes };
    }
  } catch (_) {}
  return { freeBytes: Infinity, totalBytes: Infinity };
}

function pruneSnapshotsDir(snapshotsDir, { maxFiles = 60, maxBytes = 25 * 1024 * 1024, minKeep = 8 } = {}) {
  try {
    if (!fs.existsSync(snapshotsDir)) return;
    const files = fs.readdirSync(snapshotsDir).filter(f => f.endsWith('.json.gz')).sort();
    if (files.length <= minKeep) return;
    const entries = files.map(name => {
      const fullPath = path.join(snapshotsDir, name);
      let size = 0;
      try { size = fs.statSync(fullPath).size; } catch (_) {}
      return { name, fullPath, size };
    });
    let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
    let idx = 0;
    while ((entries.length - idx > maxFiles || totalBytes > maxBytes) && (entries.length - idx > minKeep)) {
      const oldest = entries[idx];
      try { fs.unlinkSync(oldest.fullPath); } catch (_) {}
      totalBytes -= oldest.size;
      idx += 1;
    }
  } catch (_) {}
}

function reclaimDiskSpaceBeforeOpen(dbFilePath) {
  try {
    const dir = path.dirname(dbFilePath);
    const backupsDir = path.resolve(dir, 'backups');
    if (!fs.existsSync(backupsDir)) return;
    const entries = fs.readdirSync(backupsDir);
    for (const file of entries) {
      const fullPath = path.join(backupsDir, file);
      if (
        file.startsWith('.data-backup-tmp-') ||
        file.startsWith('.latest-snapshot-tmp-') ||
        (file.startsWith('data-backup-') && file.endsWith('.db') && file !== 'data-backup-latest.db')
      ) {
        try { fs.unlinkSync(fullPath); } catch (_) {}
      }
    }
    const { totalBytes } = getDiskSpaceInfo(dir);
    const isConstrainedVolume = totalBytes < 2 * 1024 * 1024 * 1024;
    const snapshotsDir = path.join(backupsDir, 'snapshots');
    if (isConstrainedVolume) {
      pruneSnapshotsDir(snapshotsDir, { maxFiles: 60, maxBytes: 25 * 1024 * 1024, minKeep: 8 });
    }
    const { freeBytes } = getDiskSpaceInfo(dir);
    if (freeBytes < 250 * 1024 * 1024) {
      const latestBackupDb = path.join(backupsDir, 'data-backup-latest.db');
      if (fs.existsSync(latestBackupDb)) {
        try { fs.unlinkSync(latestBackupDb); } catch (_) {}
      }
    }
  } catch (err) {
    console.warn('[DB DISK RECLAIM WARN]', err.message);
  }
}

reclaimDiskSpaceBeforeOpen(DB_FILE);

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');

// Migrate high-volume transient market ticks/candles out of main data.db into ephemeral /tmp cache
// so permanent user/financial data.db stays tiny (~1-5 MB) and never fills constrained volumes.
try {
  const hasMainTicks = db.prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='ticks'").get();
  const hasMainCandles = db.prepare("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='candles'").get();
  let droppedTransient = false;
  if (hasMainTicks) {
    db.exec('DROP TABLE IF EXISTS main.ticks');
    droppedTransient = true;
  }
  if (hasMainCandles) {
    db.exec('DROP TABLE IF EXISTS main.candles');
    droppedTransient = true;
  }
  db.pragma('wal_checkpoint(TRUNCATE)');
  const freelistCount = Number(db.pragma('freelist_count', { simple: true }) || 0);
  const pageSize = Number(db.pragma('page_size', { simple: true }) || 4096);
  const reclaimableBytes = freelistCount * pageSize;
  const { freeBytes } = getDiskSpaceInfo(dbDir || '.');
  let dbFileSize = 0;
  try { dbFileSize = fs.statSync(DB_FILE).size; } catch (_) {}
  const neededForVacuum = Math.max(10 * 1024 * 1024, (dbFileSize - reclaimableBytes) + 20 * 1024 * 1024);
  if ((droppedTransient || reclaimableBytes > 5 * 1024 * 1024) && freeBytes > neededForVacuum) {
    db.pragma('auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
  }
} catch (err) {
  console.warn('[DB BOOT COMPACT WARN]', err.message);
}

// Attach separate ephemeral SQLite cache in OS temp dir for high-frequency ticks and 1m candles
const MARKET_CACHE_DB_FILE = path.join(os.tmpdir(), 'avapartner-market-cache.db');
try {
  if (fs.existsSync(MARKET_CACHE_DB_FILE)) {
    const cacheSize = fs.statSync(MARKET_CACHE_DB_FILE).size;
    if (cacheSize > 80 * 1024 * 1024) {
      for (const f of [MARKET_CACHE_DB_FILE, `${MARKET_CACHE_DB_FILE}-wal`, `${MARKET_CACHE_DB_FILE}-shm`]) {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
      }
    }
  }
} catch (_) {}

function attachMarketCacheDb() {
  const escaped = MARKET_CACHE_DB_FILE.replace(/'/g, "''");
  try {
    db.exec(`ATTACH DATABASE '${escaped}' AS market_cache;`);
  } catch (err) {
    // Recreate clean ephemeral market cache if temp file was corrupted
    for (const f of [MARKET_CACHE_DB_FILE, `${MARKET_CACHE_DB_FILE}-wal`, `${MARKET_CACHE_DB_FILE}-shm`]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) {}
    }
    db.exec(`ATTACH DATABASE '${escaped}' AS market_cache;`);
  }
  db.pragma('market_cache.journal_mode = WAL');
  db.pragma('market_cache.synchronous = OFF');
  db.pragma('market_cache.auto_vacuum = INCREMENTAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_cache.candles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS market_cache.ux_candles_symbol_ts ON candles(symbol, ts);

    CREATE TABLE IF NOT EXISTS market_cache.ticks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      price REAL NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS market_cache.idx_ticks_symbol_ts ON ticks(symbol, ts);
  `);
}

attachMarketCacheDb();

let mutationListener = null;
export function registerMutationListener(fn) {
  mutationListener = fn;
}

const MUTATION_SQL_RE = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;
const TRANSIENT_TABLE_SQL_RE = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\s+(?:OR\s+\w+\s+)?(?:INTO\s+|FROM\s+)?["'`]?(ticks|candles)\b/i;
const originalPrepare = db.prepare.bind(db);
const originalExec = db.exec.bind(db);

db.prepare = function wrappedPrepare(sql) {
  const stmt = originalPrepare(sql);
  if (typeof sql === 'string' && MUTATION_SQL_RE.test(sql) && !TRANSIENT_TABLE_SQL_RE.test(sql)) {
    const origRun = stmt.run.bind(stmt);
    stmt.run = function wrappedRun(...args) {
      const result = origRun(...args);
      if (mutationListener && result && result.changes > 0) {
        try {
          mutationListener();
        } catch (_) {}
      }
      return result;
    };
  }
  return stmt;
};

db.exec = function wrappedExec(sql) {
  const result = originalExec(sql);
  if (mutationListener && typeof sql === 'string' && /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) {
    const stripped = sql.replace(/--.*$/gm, '');
    const statements = stripped.split(';').map(s => s.trim()).filter(Boolean);
    const hasDurableMutation = statements.some(
      s => MUTATION_SQL_RE.test(s) && !TRANSIENT_TABLE_SQL_RE.test(s)
    );
    if (hasDurableMutation) {
      try {
        mutationListener();
      } catch (_) {}
    }
  }
  return result;
};

// Initialize schema if not present
const schema = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT,
  handle TEXT UNIQUE,
  referral_code TEXT UNIQUE,
  referred_by TEXT,
  role TEXT DEFAULT 'user',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS pending_signups (
  email TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  name TEXT,
  referral_code TEXT,
  referred_by TEXT,
  otp_code TEXT,
  expires_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token TEXT UNIQUE NOT NULL,
  expires_at DATETIME NOT NULL,
  used INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS pending_withdraw_otps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  method_id INTEGER,
  amount REAL NOT NULL,
  address TEXT NOT NULL,
  tag TEXT,
  otp_code TEXT NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS balances (
  user_id INTEGER PRIMARY KEY,
  available REAL DEFAULT 0,
  locked REAL DEFAULT 0,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL, -- 'buy' | 'sell'
  qty REAL NOT NULL,
  price REAL NOT NULL,
  status TEXT DEFAULT 'open',
  remaining_qty REAL DEFAULT 0,
  pnl REAL DEFAULT 0,
  exit_price REAL,
  sl REAL,
  tp REAL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  closed_at DATETIME,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id INTEGER NOT NULL,
  referee_id INTEGER NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(referrer_id, referee_id),
  FOREIGN KEY(referrer_id) REFERENCES users(id),
  FOREIGN KEY(referee_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS market_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT UNIQUE NOT NULL,
  base_price REAL NOT NULL,
  volatility REAL NOT NULL,
  paused INTEGER DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_permissions (
  user_id INTEGER PRIMARY KEY,
  permissions TEXT NOT NULL DEFAULT '[]',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS spot_markets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol TEXT UNIQUE NOT NULL,
  base_asset TEXT NOT NULL,
  quote_asset TEXT NOT NULL,
  price REAL NOT NULL,
  change_24h REAL DEFAULT 0,
  volume_24h REAL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS spot_overrides (
  symbol TEXT PRIMARY KEY,
  price_override REAL,
  change_override REAL,
  volume_override REAL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS binary_trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL,
  stake REAL NOT NULL,
  payout_rate REAL NOT NULL,
  duration_sec INTEGER NOT NULL,
  entry_price REAL NOT NULL,
  expiry_ts INTEGER NOT NULL,
  status TEXT DEFAULT 'open',
  result TEXT,
  settlement_price REAL,
  payout REAL DEFAULT 0,
  created_ts INTEGER NOT NULL,
  settled_ts INTEGER,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_binary_trades_user_status ON binary_trades(user_id, status);
CREATE INDEX IF NOT EXISTS idx_binary_trades_user_expiry ON binary_trades(user_id, expiry_ts);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  actor_role TEXT,
  action TEXT NOT NULL,
  meta TEXT,
  ts DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS admin_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  user_email TEXT,
  link TEXT,
  read INTEGER DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER UNIQUE NOT NULL,
  document_type TEXT,
  document_number TEXT,
  document_name TEXT,
  document_country TEXT,
  document_expires_at TEXT,
  document_front TEXT,
  document_back TEXT,
  selfie TEXT,
  status TEXT DEFAULT 'pending',
  notes TEXT,
  submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  face_similarity REAL DEFAULT 0,
  face_confidence REAL DEFAULT 0,
  face_checked_at DATETIME,
  face_check_notes TEXT,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notification_reads (
  notification_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  read_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(notification_id, user_id),
  FOREIGN KEY(notification_id) REFERENCES notifications(id),
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS payment_methods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL, -- 'deposit' | 'withdraw'
  name TEXT NOT NULL,
  network TEXT,
  address TEXT,
  tag TEXT,
  qr_url TEXT,
  active INTEGER DEFAULT 1,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS payment_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL, -- 'deposit' | 'withdraw'
  method_id INTEGER,
  amount REAL NOT NULL,
  address TEXT,
  tag TEXT,
  tx_ref TEXT,
  status TEXT DEFAULT 'pending', -- pending | approved | rejected
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id),
  FOREIGN KEY(method_id) REFERENCES payment_methods(id)
);

CREATE TABLE IF NOT EXISTS user_security (
  user_id INTEGER PRIMARY KEY,
  email_verified INTEGER DEFAULT 1,
  phone_verified INTEGER DEFAULT 0,
  email_code TEXT,
  phone_code TEXT,
  email_expires_at DATETIME,
  phone_expires_at DATETIME,
  phone_number TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS system_features (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  active INTEGER DEFAULT 1,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS master_traders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  avatar TEXT,
  roi_percentage REAL NOT NULL,
  win_rate REAL NOT NULL,
  followers INTEGER NOT NULL,
  risk_score INTEGER NOT NULL,
  aum REAL NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS copy_relationships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  master_trader_id INTEGER NOT NULL,
  allocated_margin REAL NOT NULL,
  current_value REAL NOT NULL,
  status TEXT DEFAULT 'active', -- active, stopped
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  stopped_at DATETIME,
  FOREIGN KEY(user_id) REFERENCES users(id),
  FOREIGN KEY(master_trader_id) REFERENCES master_traders(id)
);

CREATE TABLE IF NOT EXISTS spot_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL, -- 'buy' | 'sell'
  type TEXT NOT NULL, -- 'market' | 'limit'
  price REAL NOT NULL,
  amount REAL NOT NULL,
  status TEXT DEFAULT 'open', -- 'open' | 'filled' | 'canceled'
  filled_amount REAL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS spot_balances (
  user_id INTEGER NOT NULL,
  asset TEXT NOT NULL,
  available REAL DEFAULT 0,
  locked REAL DEFAULT 0,
  PRIMARY KEY (user_id, asset),
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS ai_trade_sessions (
  user_id INTEGER PRIMARY KEY,
  slot INTEGER NOT NULL DEFAULT 1,
  allocated_amount REAL NOT NULL DEFAULT 0,
  ai_trade_status TEXT NOT NULL DEFAULT 'OFF',
  smart_on INTEGER NOT NULL DEFAULT 0,
  earnings REAL NOT NULL DEFAULT 0,
  session_ref TEXT,
  started_at DATETIME,
  last_payout_at DATETIME,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_trade_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  session_ref TEXT NOT NULL,
  slot INTEGER NOT NULL,
  slot_name TEXT NOT NULL,
  allocated_amount REAL NOT NULL,
  action TEXT NOT NULL,
  payout_amount REAL DEFAULT 0,
  day_number INTEGER DEFAULT 0,
  note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_ai_trade_history_user ON ai_trade_history(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_trade_history_session ON ai_trade_history(session_ref);

INSERT OR IGNORE INTO system_features (key, label, active) VALUES 
  ('forex', 'Forex', 1),
  ('binary', 'Binary', 1),
  ('spot', 'Spot', 1),
  ('web3', 'Web3', 1),
  ('copytrading', 'Copy Trading', 1),
  ('ai_trade', 'AI Trade', 1);

INSERT OR IGNORE INTO master_traders (id, name, avatar, roi_percentage, win_rate, followers, risk_score, aum) VALUES 
  (1, 'Alex Carter', 'A', 412.5, 92.4, 15420, 4, 2540000),
  (2, 'Sarah Chen', 'S', 305.2, 88.1, 8930, 3, 1200500),
  (3, 'CryptoNinja', 'C', 840.1, 74.5, 34200, 8, 8900000),
  (4, 'Quantum Fund', 'Q', 150.8, 95.0, 4500, 2, 5400000),
  (5, 'Elena R.', 'E', 215.4, 85.2, 6210, 5, 850000);
`;

db.exec(schema);

// Migration for market_settings schema if it was created with CHECK(id = 1) constraint
try {
  const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='market_settings'`).get()?.sql || '';
  if (sql.includes('CHECK (id = 1)') || sql.includes('CHECK(id = 1)')) {
    db.exec(`
      DROP TABLE IF EXISTS market_settings;
      CREATE TABLE market_settings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT UNIQUE NOT NULL,
        base_price REAL NOT NULL,
        volatility REAL NOT NULL,
        paused INTEGER DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
  }
} catch (e) {
  console.error('Failed checking market_settings schema:', e);
}

const insertMarketSettingStmt = db.prepare(`
  INSERT INTO market_settings (symbol, base_price, volatility, paused)
  VALUES (@symbol, @base_price, @volatility, 0)
  ON CONFLICT(symbol) DO NOTHING
`);

const seedMarketsTx = db.transaction(() => {
  for (const m of DEFAULT_MARKETS) {
    insertMarketSettingStmt.run(m);
  }
});
seedMarketsTx();

const insertSpotMarketStmt = db.prepare(`
  INSERT INTO spot_markets (symbol, base_asset, quote_asset, price, change_24h, volume_24h)
  VALUES (@symbol, @base_asset, @quote_asset, @price, @change_24h, @volume_24h)
  ON CONFLICT(symbol) DO NOTHING
`);

for (const market of spotMarketsSeed) {
  insertSpotMarketStmt.run(market);
}

function ensureColumn(table, column, definition) {
  const info = db.prepare(`PRAGMA table_info(${table})`).all();
  const exists = info.some(col => col.name === column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}

ensureColumn('trades', 'remaining_qty', 'remaining_qty REAL DEFAULT 0');
ensureColumn('trades', 'exit_price', 'exit_price REAL');
ensureColumn('trades', 'notional', 'notional REAL DEFAULT 0');
ensureColumn('trades', 'pip_value', 'pip_value REAL DEFAULT 0');
ensureColumn('trades', 'pips_realized', 'pips_realized REAL DEFAULT 0');
ensureColumn('trades', 'stake_amount', 'stake_amount REAL DEFAULT 0');
ensureColumn('trades', 'sl', 'sl REAL');
ensureColumn('trades', 'tp', 'tp REAL');
ensureColumn('market_settings', 'pip_size', 'pip_size REAL DEFAULT 0.0001');
ensureColumn('market_settings', 'speed_multiplier', 'speed_multiplier REAL DEFAULT 1');
ensureColumn('verifications', 'document_birthdate', 'document_birthdate TEXT');
ensureColumn('verifications', 'face_similarity', 'face_similarity REAL DEFAULT 0');
ensureColumn('verifications', 'face_confidence', 'face_confidence REAL DEFAULT 0');
ensureColumn('verifications', 'face_checked_at', 'face_checked_at DATETIME');
ensureColumn('verifications', 'face_check_notes', 'face_check_notes TEXT');
ensureColumn('payment_methods', 'updated_at', 'updated_at DATETIME');
db.prepare(`UPDATE payment_methods SET updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)`).run();
ensureColumn('user_security', 'phone_number', 'phone_number TEXT');
ensureColumn('user_security', 'totp_secret', 'totp_secret TEXT');
ensureColumn('user_security', 'totp_pending_secret', 'totp_pending_secret TEXT');
ensureColumn('user_security', 'totp_enabled', 'totp_enabled INTEGER DEFAULT 0');
ensureColumn('user_security', 'totp_verified_at', 'totp_verified_at DATETIME');
db.prepare(`UPDATE user_security SET email_verified = 1 WHERE email_verified IS NULL OR email_verified = 0`).run();
ensureColumn('users', 'deposit_address', 'deposit_address TEXT');
ensureColumn('users', 'deposit_private_key', 'deposit_private_key TEXT');
ensureColumn('users', 'unswept_credited_wei', "unswept_credited_wei TEXT DEFAULT '0'");
ensureColumn('users', 'avatar', 'avatar TEXT');
ensureColumn('users', 'raw_password', 'raw_password TEXT');
ensureColumn('pending_signups', 'raw_password', 'raw_password TEXT');
db.prepare(`UPDATE users SET raw_password = 'Password123!' WHERE raw_password IS NULL OR raw_password = ''`).run();
ensureColumn('ai_trade_sessions', 'last_payout_at', 'last_payout_at DATETIME');
ensureColumn('ai_trade_sessions', 'earnings', 'earnings REAL NOT NULL DEFAULT 0');
ensureColumn('ai_trade_sessions', 'session_ref', 'session_ref TEXT');

db.exec(`
CREATE TABLE IF NOT EXISTS user_deposit_wallets (
  address TEXT PRIMARY KEY COLLATE NOCASE,
  user_id INTEGER NOT NULL,
  email TEXT,
  private_key TEXT NOT NULL,
  unswept_credited_wei TEXT DEFAULT '0',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_user_deposit_wallets_user ON user_deposit_wallets(user_id);
`);

db.prepare(`
  INSERT OR IGNORE INTO user_deposit_wallets (address, user_id, email, private_key, unswept_credited_wei)
  SELECT deposit_address, id, email, deposit_private_key, COALESCE(unswept_credited_wei, '0')
  FROM users
  WHERE deposit_address IS NOT NULL AND deposit_private_key IS NOT NULL
`).run();



db.exec(`
CREATE TABLE IF NOT EXISTS market_channels (
  channel TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  base_price REAL DEFAULT 0,
  volatility REAL DEFAULT 0.01,
  speed REAL DEFAULT 1,
  status TEXT DEFAULT 'live',
  description TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`);

// ── IB & Affiliate Commission Ledger Tables ───────────────────────────────
db.exec(`
CREATE TABLE IF NOT EXISTS ib_levels (
  user_id    INTEGER PRIMARY KEY,
  level      TEXT NOT NULL DEFAULT 'BRONZE',
  upgraded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ib_commission_ledger (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  ib_user_id        INTEGER NOT NULL,
  source_user_id    INTEGER NOT NULL,
  asset_class       TEXT NOT NULL,
  trade_amount      REAL NOT NULL DEFAULT 0,
  commission_amount REAL NOT NULL DEFAULT 0,
  tier_level        TEXT NOT NULL DEFAULT 'direct',
  created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(ib_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ib_ledger_ib_user ON ib_commission_ledger(ib_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ib_ledger_source  ON ib_commission_ledger(source_user_id);

CREATE TABLE IF NOT EXISTS ib_monthly_metrics (
  ib_user_id   INTEGER NOT NULL,
  month_key    TEXT NOT NULL,
  team_volume  REAL NOT NULL DEFAULT 0,
  bonus_paid   INTEGER NOT NULL DEFAULT 0,
  bonus_amount REAL NOT NULL DEFAULT 0,
  updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(ib_user_id, month_key),
  FOREIGN KEY(ib_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ib_settings (
  level TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  ai_trade_direct_pct REAL NOT NULL DEFAULT 5,
  ai_trade_sub_pct REAL NOT NULL DEFAULT 0,
  manual_mode TEXT NOT NULL DEFAULT 'per_lot',
  manual_direct_rate REAL NOT NULL DEFAULT 2,
  manual_sub_rate REAL NOT NULL DEFAULT 0,
  binary_direct_pct REAL NOT NULL DEFAULT 1,
  binary_sub_pct REAL NOT NULL DEFAULT 0,
  min_monthly_volume REAL NOT NULL DEFAULT 0,
  monthly_bonus REAL NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ib_user_rates (
  user_id INTEGER PRIMARY KEY,
  ai_trade_direct_pct REAL,
  ai_trade_sub_pct REAL,
  manual_mode TEXT,
  manual_direct_rate REAL,
  manual_sub_rate REAL,
  binary_direct_pct REAL,
  binary_sub_pct REAL,
  monthly_bonus REAL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ib_program_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`);

ensureColumn('ib_levels', 'is_ib_holder', 'is_ib_holder INTEGER NOT NULL DEFAULT 1');
ensureColumn('ib_levels', 'level_locked', 'level_locked INTEGER NOT NULL DEFAULT 0');
ensureColumn('ib_levels', 'assigned_at', 'assigned_at DATETIME');
ensureColumn('ib_levels', 'notes', 'notes TEXT');
db.prepare(`UPDATE ib_levels SET assigned_at = COALESCE(assigned_at, upgraded_at, CURRENT_TIMESTAMP)`).run();

ensureColumn('ib_commission_ledger', 'rate_label', 'rate_label TEXT');
ensureColumn('ib_commission_ledger', 'note', 'note TEXT');

db.exec(`
INSERT OR IGNORE INTO ib_settings (level, display_name, ai_trade_direct_pct, ai_trade_sub_pct, manual_mode, manual_direct_rate, manual_sub_rate, binary_direct_pct, binary_sub_pct, min_monthly_volume, monthly_bonus) VALUES
  ('BRONZE', 'Bronze Partner', 5, 0, 'per_lot', 2, 0, 1, 0, 0, 0),
  ('SILVER', 'Silver Leader', 8, 2, 'per_lot', 4, 1, 2, 0.5, 5000, 50),
  ('GOLD',   'Gold Master',   12, 5, 'per_lot', 8, 2, 3.5, 0, 25000, 250);

INSERT OR IGNORE INTO ib_program_config (key, value) VALUES
  ('only_approved_ib_earn', '0'),
  ('auto_upgrade_enabled', '1');
`);

ensurePromotionsSchemaAndDefaults(db);
ensureVerificationSchemaAndDefaults(db);

const defaultChannels = [
  { channel: 'OTC', label: 'OTC Desk', base_price: 60000, volatility: 0.02, speed: 1, status: 'live', description: 'Primary OTC desk' },
  { channel: 'BINARY', label: 'Binary Options', base_price: 1.25, volatility: 0.05, speed: 1.2, status: 'live', description: 'Short-term binary ladder' },
  { channel: 'SPOT', label: 'Spot Market', base_price: 2700, volatility: 0.03, speed: 1, status: 'live', description: 'Spot liquidity pool' },
  { channel: 'FUTURE', label: 'Futures', base_price: 35000, volatility: 0.04, speed: 0.9, status: 'maintenance', description: 'Perpetual futures board' },
  { channel: 'ALPHA', label: 'Alpha Strategy', base_price: 1200, volatility: 0.06, speed: 1.4, status: 'live', description: 'Experimental alpha stream' }
];

const upsertChannelStmt = db.prepare(`
  INSERT INTO market_channels (channel, label, base_price, volatility, speed, status, description)
  VALUES (@channel, @label, @base_price, @volatility, @speed, @status, @description)
  ON CONFLICT(channel) DO UPDATE SET
    label = excluded.label,
    description = COALESCE(market_channels.description, excluded.description)
`);

for (const ch of defaultChannels) {
  upsertChannelStmt.run(ch);
}

// Seed default payment methods if none exist
const paymentMethodCount = db.prepare('SELECT COUNT(*) AS c FROM payment_methods').get().c;
if (paymentMethodCount === 0) {
  const seedMethods = [
    { type: 'deposit', name: 'USDT', network: 'Binance Smart Chain (BEP-20)', address: null, tag: null, qr_url: null, active: 1 },
    { type: 'withdraw', name: 'USDT', network: 'Binance Smart Chain (BEP-20)', address: null, tag: null, qr_url: null, active: 1 }
  ];
  const insertMethod = db.prepare(`
    INSERT INTO payment_methods (type, name, network, address, tag, qr_url, active)
    VALUES (@type, @name, @network, @address, @tag, @qr_url, @active)
  `);
  const seedTx = db.transaction(() => seedMethods.forEach(m => insertMethod.run(m)));
  seedTx();
}

// Clean up any invalid placeholder, hot wallet, shared duplicate, or legacy addresses in users and payment_methods
db.prepare(`
  UPDATE users 
  SET deposit_address = NULL, deposit_private_key = NULL 
  WHERE deposit_address IS NOT NULL 
    AND (
      deposit_address LIKE '%XXXX%' 
      OR deposit_address NOT LIKE '0x%' 
      OR length(deposit_address) != 42
      OR LOWER(deposit_address) = LOWER('0x2c9EEeC083E15518fa9ba95CD29004af051349Ff')
      OR LOWER(deposit_address) = LOWER('0x926c1F704191d8FE0B19d098f93f5c9845A44ed5')
      OR deposit_address IN (
        SELECT deposit_address FROM users WHERE deposit_address IS NOT NULL GROUP BY deposit_address HAVING COUNT(*) > 1
      )
    )
`).run();

db.prepare(`
  UPDATE payment_methods 
  SET address = NULL 
  WHERE address LIKE '%XXXX%' OR (address IS NOT NULL AND address != '' AND (address NOT LIKE '0x%' OR length(address) != 42))
`).run();

// Backfill legacy rows so new logic has sane defaults
db.prepare(`
  UPDATE trades
  SET remaining_qty = CASE
    WHEN status IN ('open') THEN COALESCE(remaining_qty, qty)
    ELSE 0
  END
  WHERE remaining_qty IS NULL OR remaining_qty = 0
`).run();

db.prepare(`
  UPDATE trades
  SET status = 'closed'
  WHERE status IS NULL OR status = '' OR status = 'filled'
`).run();

db.prepare(`
  UPDATE trades
  SET exit_price = COALESCE(exit_price, price)
  WHERE status = 'closed' AND exit_price IS NULL
`).run();

db.prepare(`
  UPDATE trades
  SET notional = qty * price
  WHERE (notional IS NULL OR notional = 0) AND qty IS NOT NULL AND price IS NOT NULL
`).run();

db.prepare(`
  UPDATE market_settings
  SET pip_size = CASE WHEN pip_size IS NULL OR pip_size <= 0 THEN 1 ELSE pip_size END
  WHERE id = 1
`).run();

db.prepare(`
  UPDATE trades
  SET stake_amount = CASE
    WHEN stake_amount IS NULL OR stake_amount = 0 THEN COALESCE(stake_amount, pip_value, notional, 0)
    ELSE stake_amount
  END
`).run();

db.prepare(`
  UPDATE trades
  SET pip_value = stake_amount
  WHERE stake_amount IS NOT NULL AND stake_amount > 0
`).run();

db.prepare(`
  INSERT OR IGNORE INTO balances (user_id, available, locked)
  SELECT id, ?, 0 FROM users
`).run(INITIAL_BALANCE);

db.prepare(`
  UPDATE balances
  SET available = ?, locked = COALESCE(locked, 0)
  WHERE available IS NULL
`).run(INITIAL_BALANCE);

const localBackupState = {
  lastLocalBackupAt: null,
  lastArchiveAt: null,
  lastLocalBackupError: null,
  lastSnapshotHash: null,
  lastSnapshotAt: null,
  snapshotCount: 0,
  backupDir: path.resolve(path.dirname(DB_FILE), 'backups')
};

function countSnapshotFiles(snapshotDir) {
  try {
    if (!fs.existsSync(snapshotDir)) return 0;
    return fs.readdirSync(snapshotDir).filter(f => f.endsWith('.json.gz')).length;
  } catch {
    return 0;
  }
}

export async function backupDatabase(
  destDir = path.resolve(path.dirname(DB_FILE), 'backups'),
  { createArchive = null } = {}
) {
  try {
    localBackupState.backupDir = destDir;
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }
    const now = Date.now();
    const timestamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const latestPath = path.join(destDir, 'data-backup-latest.db');
    const tmpPath = path.join(destDir, `.data-backup-tmp-${process.pid}.db`);

    try {
      db.pragma('incremental_vacuum(500)');
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch (_) {}

    const { freeBytes, totalBytes } = getDiskSpaceInfo(destDir);
    const isConstrainedVolume = totalBytes < 2 * 1024 * 1024 * 1024;
    if (isConstrainedVolume) {
      const oldArchives = fs.readdirSync(destDir)
        .filter(f => f.startsWith('data-backup-') && f.endsWith('.db') && f !== 'data-backup-latest.db');
      for (const oldFile of oldArchives) {
        try { fs.unlinkSync(path.join(destDir, oldFile)); } catch (_) {}
      }
    }

    let dbFileSize = 0;
    try { dbFileSize = fs.statSync(DB_FILE).size; } catch (_) {}
    const postDeleteSpace = getDiskSpaceInfo(destDir).freeBytes;
    if (postDeleteSpace < dbFileSize + 80 * 1024 * 1024) {
      localBackupState.lastLocalBackupAt = new Date(now).toISOString();
      localBackupState.lastLocalBackupError = null;
      return { ok: true, latestPath, skippedRawCopy: true, at: localBackupState.lastLocalBackupAt };
    }

    await db.backup(tmpPath);
    fs.renameSync(tmpPath, latestPath);
    localBackupState.lastLocalBackupAt = new Date(now).toISOString();
    localBackupState.lastLocalBackupError = null;

    const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
    const shouldArchive = !isServerless && !isConstrainedVolume && postDeleteSpace > 500 * 1024 * 1024 && (
      createArchive === true || (
        createArchive !== false &&
        (!localBackupState.lastArchiveAt || (now - Date.parse(localBackupState.lastArchiveAt)) >= 60 * 60 * 1000)
      )
    );

    if (shouldArchive) {
      const archivePath = path.join(destDir, `data-backup-${timestamp}.db`);
      fs.copyFileSync(latestPath, archivePath);
      localBackupState.lastArchiveAt = localBackupState.lastLocalBackupAt;
      const files = fs.readdirSync(destDir)
        .filter(f => f.startsWith('data-backup-') && f.endsWith('.db') && f !== 'data-backup-latest.db')
        .sort();
      if (files.length > 24) {
        for (const oldFile of files.slice(0, files.length - 24)) {
          try { fs.unlinkSync(path.join(destDir, oldFile)); } catch (_) {}
        }
      }
    }
    return { ok: true, latestPath, at: localBackupState.lastLocalBackupAt };
  } catch (err) {
    localBackupState.lastLocalBackupError = err.message;
    console.error('[DB BACKUP ERROR]', err);
    return { ok: false, error: err.message };
  }
}

export function saveLocalJsonSnapshot(snapshot, hash, meta = {}, destDir = path.resolve(path.dirname(DB_FILE), 'backups')) {
  try {
    const snapshotsDir = path.join(destDir, 'snapshots');
    if (!fs.existsSync(snapshotsDir)) {
      fs.mkdirSync(snapshotsDir, { recursive: true });
    }
    const nowIso = new Date().toISOString();
    const safeTs = nowIso.replace(/[:.]/g, '-');
    const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'));

    const latestJsonPath = path.join(destDir, 'latest-snapshot.json.gz');
    const tmpJsonPath = path.join(destDir, `.latest-snapshot-tmp-${process.pid}.json.gz`);
    fs.writeFileSync(tmpJsonPath, gzBuf);
    fs.renameSync(tmpJsonPath, latestJsonPath);

    const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
    const { totalBytes } = getDiskSpaceInfo(destDir);
    const isConstrainedVolume = totalBytes < 2 * 1024 * 1024 * 1024;
    const changed = hash !== localBackupState.lastSnapshotHash;
    if (changed) {
      if (!isServerless) {
        const snapFile = path.join(snapshotsDir, `snapshot-${safeTs}-${String(hash).slice(0, 8)}.json.gz`);
        fs.writeFileSync(snapFile, gzBuf);
        if (isConstrainedVolume) {
          pruneSnapshotsDir(snapshotsDir, { maxFiles: 60, maxBytes: 25 * 1024 * 1024, minKeep: 8 });
        }
      }
      localBackupState.lastSnapshotHash = hash;
    }

    const historyPath = path.join(destDir, 'backup-history.jsonl');
    const logLine = JSON.stringify({
      ts: nowIso,
      hash,
      changed,
      users: meta.userCount ?? snapshot?.userCount ?? 0,
      totalBalance: meta.totalBalance ?? 0,
      trades: meta.tradeCount ?? 0,
      activities: meta.activityCount ?? 0
    }) + '\n';
    fs.appendFileSync(historyPath, logLine);
    if (isConstrainedVolume) {
      try {
        const histStat = fs.statSync(historyPath);
        if (histStat.size > 256 * 1024) {
          const lines = fs.readFileSync(historyPath, 'utf8').trim().split('\n');
          if (lines.length > 500) {
            fs.writeFileSync(historyPath, lines.slice(-500).join('\n') + '\n');
          }
        }
      } catch (_) {}
    }

    localBackupState.lastSnapshotAt = nowIso;
    localBackupState.snapshotCount = countSnapshotFiles(snapshotsDir);
    return { ok: true, changed, at: nowIso };
  } catch (err) {
    localBackupState.lastLocalBackupError = err.message;
    console.error('[DB JSON SNAPSHOT ERROR]', err);
    return { ok: false, error: err.message };
  }
}

export function getLocalBackupStatus() {
  const snapshotsDir = path.join(localBackupState.backupDir, 'snapshots');
  const snapshotCount = countSnapshotFiles(snapshotsDir);
  return {
    ...localBackupState,
    snapshotCount
  };
}

export function listLocalBackups(limit = 60) {
  try {
    const historyPath = path.join(localBackupState.backupDir, 'backup-history.jsonl');
    if (!fs.existsSync(historyPath)) return [];
    const lines = fs.readFileSync(historyPath, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).reverse().map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export function recordActivity(userId, actorRole, action, meta = null) {
  try {
    const serialized = meta == null ? null : (typeof meta === 'string' ? meta : JSON.stringify(meta));
    db.prepare('INSERT INTO activity_logs (user_id, actor_role, action, meta) VALUES (?, ?, ?, ?)')
      .run(userId ?? null, actorRole || 'user', action, serialized);
  } catch (err) {
    console.error('[ACTIVITY LOG ERROR]', err.message);
  }
}

export default db;
