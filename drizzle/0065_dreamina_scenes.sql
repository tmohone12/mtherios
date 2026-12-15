-- Per-private-library recovery records. The CLI owns credentials and credit tokens.
CREATE TABLE IF NOT EXISTS dreamina_scenes (
    id uuid PRIMARY KEY,
    story_id text NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    entry_id text NOT NULL REFERENCES story_entries(id) ON DELETE CASCADE,
    account_hash text NOT NULL,
    prompt text NOT NULL,
    model text NOT NULL,
    canvas_id uuid NOT NULL,
    canvas_url text,
    node_id text,
    quote_version text,
    credit_limit integer CHECK (credit_limit >= 0),
    state text NOT NULL CHECK (state IN ('draft','quoted','checking','running','complete','failed')),
    asset_id text REFERENCES assets(id) ON DELETE SET NULL,
    message text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dreamina_story_entry_idx ON dreamina_scenes (story_id, entry_id, created_at DESC);
CREATE INDEX IF NOT EXISTS dreamina_story_owner_idx ON dreamina_scenes (story_id, account_hash, created_at DESC);
