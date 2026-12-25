-- Remove the closed CHECK constraint from diagrams.diagram_type (DISPATCH-160)
--
-- DISPATCH-160 step 3 requires unknown Mermaid keywords be stored verbatim
-- ("keep unknown types visible") rather than silently clamped to 'flowchart'.
-- The CHECK listed only 7 values and omitted 'er', so register_diagram could
-- not honour that: an erDiagram either failed the INSERT with
-- SQLITE_CONSTRAINT_CHECK or had to be degraded to 'flowchart'.
--
-- Mermaid controls this vocabulary upstream and adds keywords over time
-- (mindmap, journey, timeline, quadrantChart, gitGraph, ...), so a closed enum
-- in our schema guarantees the failure recurs with every new diagram type.
-- Dropping it makes diagram_type accept any TEXT, matching the precedent set
-- by 005-remove-check-constraints.sql for doc_relationships.relationship_type.
--
-- Implementation: table rebuild (SQLite cannot DROP CONSTRAINT).
--
-- NOTE: columns are listed EXPLICITLY rather than using INSERT ... SELECT *.
-- Deployed databases received curated_url / curated_at / repository via
-- ALTER TABLE ADD COLUMN, which appends them after stale, so their physical
-- column order does NOT match schema.sql. A positional `SELECT *` would
-- silently write generated_at into curated_url on those databases.

DROP VIEW IF EXISTS pending_relinks;
DROP VIEW IF EXISTS stale_diagrams;

CREATE TABLE diagrams_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER,
  folder_node_id INTEGER,
  diagram_type TEXT NOT NULL,
  name TEXT NOT NULL,
  mermaid_path TEXT,
  figjam_url TEXT,
  figjam_file_key TEXT,
  curated_url TEXT,
  curated_at TEXT,
  repository TEXT,
  generated_at TEXT NOT NULL,
  source_hash TEXT,
  stale BOOLEAN DEFAULT 0,
  FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE SET NULL,
  FOREIGN KEY (folder_node_id) REFERENCES folder_nodes(id) ON DELETE SET NULL
);

INSERT INTO diagrams_new (
  id, document_id, folder_node_id, diagram_type, name, mermaid_path,
  figjam_url, figjam_file_key, curated_url, curated_at, repository,
  generated_at, source_hash, stale
)
SELECT
  id, document_id, folder_node_id, diagram_type, name, mermaid_path,
  figjam_url, figjam_file_key, curated_url, curated_at, repository,
  generated_at, source_hash, stale
FROM diagrams;

DROP TABLE diagrams;

ALTER TABLE diagrams_new RENAME TO diagrams;

CREATE INDEX IF NOT EXISTS idx_diagrams_type ON diagrams(diagram_type);
CREATE INDEX IF NOT EXISTS idx_diagrams_doc ON diagrams(document_id);
CREATE INDEX IF NOT EXISTS idx_diagrams_folder ON diagrams(folder_node_id);
CREATE INDEX IF NOT EXISTS idx_diagrams_figjam ON diagrams(figjam_file_key);
CREATE INDEX IF NOT EXISTS idx_diagrams_stale ON diagrams(stale) WHERE stale = 1;
CREATE INDEX IF NOT EXISTS idx_diagrams_curated ON diagrams(curated_url);
CREATE INDEX IF NOT EXISTS idx_diagrams_repo ON diagrams(repository);

CREATE VIEW IF NOT EXISTS pending_relinks AS
SELECT
  id,
  name,
  diagram_type,
  repository,
  figjam_url AS generated_url,
  curated_url,
  mermaid_path,
  generated_at
FROM diagrams
WHERE curated_url IS NULL AND figjam_url IS NOT NULL;

CREATE VIEW IF NOT EXISTS stale_diagrams AS
SELECT
  dg.id,
  dg.name,
  dg.diagram_type,
  dg.mermaid_path,
  dg.figjam_url,
  dg.curated_url,
  dg.repository,
  dg.generated_at,
  CASE
    WHEN dg.curated_url IS NOT NULL THEN 'curated'
    WHEN dg.stale = 1 THEN 'stale'
    ELSE 'generated'
  END as status,
  COALESCE(d.path, fn.path) as source_path
FROM diagrams dg
LEFT JOIN documents d ON dg.document_id = d.id
LEFT JOIN folder_nodes fn ON dg.folder_node_id = fn.id
WHERE dg.stale = 1 OR dg.curated_url IS NULL;
