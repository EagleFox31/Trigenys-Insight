import { sql, type MigrateUpArgs, type MigrateDownArgs } from '@payloadcms/db-postgres'

// Static DDL is also executed verbatim by the isolated PostgreSQL lab.
export const intentLedgerDDL = `
  CREATE TABLE insight_social_intents (
    claim_id uuid PRIMARY KEY,
    post_id integer NOT NULL CHECK (post_id > 0),
    locale text NOT NULL CHECK (locale IN ('fr', 'en')),
    channel_id text NOT NULL CHECK (channel_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    occurrence_key text NOT NULL CHECK (occurrence_key ~ '^[a-z0-9][a-z0-9:_-]{0,159}$'),
    task_id uuid NOT NULL,
    approval_id uuid NOT NULL,
    payload_sha256 varchar(64) NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (post_id, locale, channel_id, occurrence_key)
  );
  CREATE TABLE insight_social_intent_exports (
    claim_id uuid PRIMARY KEY REFERENCES insight_social_intents(claim_id) ON DELETE RESTRICT,
    export_id uuid NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
  );
`

export const intentLedgerRollbackDDL = `
  LOCK TABLE insight_social_intents, insight_social_intent_exports IN ACCESS EXCLUSIVE MODE;
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM insight_social_intents) THEN
      RAISE EXCEPTION 'Refusing to erase retained social publication intent claims';
    END IF;
  END $$;
  DROP TABLE insight_social_intent_exports;
  DROP TABLE insight_social_intents;
`

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(intentLedgerDDL))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql.raw(intentLedgerRollbackDDL))
}
