import { sql, type MigrateUpArgs, type MigrateDownArgs } from '@payloadcms/db-postgres'

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS insight_revision_pins (
      post_id integer NOT NULL CHECK (post_id > 0),
      native_version_id text NOT NULL CHECK (native_version_id ~ '^[1-9][0-9]*$'),
      algorithm text NOT NULL CHECK (algorithm = 'insight-post-document-v1-sha256'),
      document_hash varchar(64) NOT NULL CHECK (document_hash ~ '^[a-f0-9]{64}$'),
      documents jsonb NOT NULL CHECK (jsonb_typeof(documents) = 'object'
        AND documents ? 'fr' AND documents ? 'en'
        AND jsonb_typeof(documents->'fr') = 'object'
        AND jsonb_typeof(documents->'en') = 'object'),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (post_id, native_version_id, algorithm, document_hash)
    );
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  // A rollback must not silently erase previously retained editorial evidence.
  await db.execute(sql`
    LOCK TABLE insight_revision_pins IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM insight_revision_pins) THEN
        RAISE EXCEPTION 'Refusing to remove retained editorial revision evidence';
      END IF;
    END $$;
    DROP TABLE insight_revision_pins;
  `)
}
