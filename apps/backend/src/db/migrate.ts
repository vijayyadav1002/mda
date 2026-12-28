import { db } from './index.js';

export const SQL_SCHEMA = `
-- Users table
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(50) NOT NULL CHECK (role IN ('admin', 'editor', 'readonly')),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Allow the 'editor' role on databases created before it was added to the
-- check constraint (the role has always been enforced by backend
-- authorization logic, but the DB never accepted it as a storable value).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_role_check'
  ) THEN
    ALTER TABLE users DROP CONSTRAINT users_role_check;
  END IF;
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'editor', 'readonly'));
END $$;

-- Media assets table
CREATE TABLE IF NOT EXISTS media_assets (
  id SERIAL PRIMARY KEY,
  file_path TEXT UNIQUE NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  file_size BIGINT NOT NULL,
  file_mtime_ms BIGINT,
  mime_type VARCHAR(100) NOT NULL,
  width INTEGER,
  height INTEGER,
  duration NUMERIC,
  thumbnail_path TEXT,
  transcoded_path TEXT,
  indexed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Add transcoded_path column if it doesn't exist (for existing databases)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'media_assets' AND column_name = 'transcoded_path'
  ) THEN
    ALTER TABLE media_assets ADD COLUMN transcoded_path TEXT;
  END IF;
END $$;

-- Add capture date columns if they don't exist (for existing databases)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'media_assets' AND column_name = 'captured_at'
  ) THEN
    ALTER TABLE media_assets ADD COLUMN captured_at TIMESTAMP;
    ALTER TABLE media_assets ADD COLUMN captured_at_precision VARCHAR(10);
    ALTER TABLE media_assets ADD COLUMN captured_at_source VARCHAR(20);
  END IF;
END $$;

-- Add file_mtime_ms column if it doesn't exist (for existing databases)
ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS file_mtime_ms BIGINT;

-- App settings table (key/value overrides for runtime configuration)
CREATE TABLE IF NOT EXISTS app_settings (
  key VARCHAR(100) PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Trash bin: soft-deleted files/folders awaiting restore or purge
CREATE TABLE IF NOT EXISTS trash_items (
  id SERIAL PRIMARY KEY,
  original_path TEXT NOT NULL,
  trash_path TEXT NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  file_size BIGINT,
  mime_type VARCHAR(100),
  item_type VARCHAR(10) NOT NULL CHECK (item_type IN ('file', 'folder')),
  thumbnail_path TEXT,
  preserved_tags JSONB,
  deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Add thumbnail_path to trash_items if missing (for databases migrated earlier)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'trash_items' AND column_name = 'thumbnail_path'
  ) THEN
    ALTER TABLE trash_items ADD COLUMN thumbnail_path TEXT;
  END IF;
END $$;

-- Add preserved_tags to trash_items if missing (for databases migrated earlier)
ALTER TABLE trash_items ADD COLUMN IF NOT EXISTS preserved_tags JSONB;

-- Audit logs table
CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(100) NOT NULL,
  resource_type VARCHAR(100) NOT NULL,
  resource_id INTEGER,
  details JSONB,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Ensure user foreign keys on audit_logs and trash_items use ON DELETE SET NULL
-- so deleting a user succeeds cleanly while preserving audit history and trash items.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.conname, c.conrelid::regclass AS tbl, a.attname AS col
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.contype = 'f'
      AND c.confrelid = 'users'::regclass
      AND c.confdeltype <> 'n'
      AND (
        (c.conrelid = 'audit_logs'::regclass AND a.attname = 'user_id')
        OR (c.conrelid = 'trash_items'::regclass AND a.attname = 'deleted_by')
      )
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
    EXECUTE format(
      'ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES users(id) ON DELETE SET NULL',
      r.tbl, r.conname, r.col
    );
  END LOOP;
END $$;

-- Tags table (global, shared, normalized to lowercase)
CREATE TABLE IF NOT EXISTS tags (
  id SERIAL PRIMARY KEY,
  name VARCHAR(64) UNIQUE NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Junction table linking media assets to tags
CREATE TABLE IF NOT EXISTS media_asset_tags (
  media_asset_id INTEGER REFERENCES media_assets(id) ON DELETE CASCADE,
  tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (media_asset_id, tag_id)
);

-- Create indexes
CREATE INDEX IF NOT EXISTS idx_media_assets_file_path ON media_assets(file_path);
CREATE INDEX IF NOT EXISTS idx_media_assets_mime_type ON media_assets(mime_type);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_media_asset_tags_tag ON media_asset_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_media_assets_captured_at ON media_assets(captured_at DESC NULLS LAST);
`;

export async function migrate() {
  try {
    console.log('Running database migrations...');
    await db.query(SQL_SCHEMA);
    console.log('Migrations completed successfully');
  } catch (error) {
    console.error('Migration failed:', error);
    throw error;
  }
}

// Run migrations if executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  migrate()
    .then(() => {
      console.log('Done');
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
