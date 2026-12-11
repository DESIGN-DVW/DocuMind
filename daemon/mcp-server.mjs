// Redirect stdout -> stderr so JSON-RPC wire is never polluted
console.log = (...args) => process.stderr.write(args.join(' ') + '\n');

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { detectDiagramType } from '../processors/mermaid-processor.mjs';

/**
 * Values the diagrams.diagram_type CHECK constraint accepts
 * (scripts/db/schema.sql). Mirrored here so register_diagram can degrade
 * gracefully instead of failing the INSERT.
 */
const DIAGRAM_TYPES_ALLOWED = new Set([
  'folder_tree',
  'relationship_graph',
  'decision_tree',
  'flowchart',
  'sequence',
  'state',
  'gantt',
]);
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import Database from 'better-sqlite3';
import path from 'path';
import { z } from 'zod';
import { loadProfile } from '../context/loader.mjs';
import { findRelated } from '../graph/sqlite-traversal.mjs';
import fs from 'fs/promises';
import { indexMarkdown } from '../processors/markdown-processor.mjs';
import { analyzeRepo } from '../processors/tree-processor.mjs';
import { toFtsQuery, toFtsPhrase } from './fts-query.mjs';
import { listRepositories, resolveRepository, repoError } from './repo-resolver.mjs';
import { createBearerAuth, parseTokens } from './bearer-auth.mjs';
import { runScan, generateDiagramSnapshot as _generateDiagramSnapshot } from '../orchestrator.mjs';
import { relinkDiagram, propagateRelinkAllRepos } from '../processors/relink-processor.mjs';
import {
  lintContent,
  fixContent,
  countChangedLines,
  persistLintIssues,
} from '../processors/lint-processor.mjs';
import { translateFile } from '../processors/translate-processor.mjs';
import { buildRestyleBrief, writeDraft, availableStyles } from '../processors/style-processor.mjs';
import { writingNow } from './registry-lock.mjs';

import {
  ROOT,
  DB_PATH,
  PROFILE_PATH,
  MCP_MODE,
  MCP_TOKEN,
  MCP_CORS_ORIGINS,
} from '../config/env.mjs';
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const ctx = await loadProfile();

// Derive registryPath for curate_diagram from profile JSON
const profileFilePath = PROFILE_PATH;
const profileRaw = JSON.parse(await fs.readFile(profileFilePath, 'utf-8'));
const REGISTRY_PATH = path.resolve(
  path.dirname(profileFilePath),
  profileRaw.repositoryRegistryPath
);

const server = new McpServer({ name: 'DocuMind', version: '3.0.0' });

// ─────────────────────────────────────────────────────────────────────────────
// Path validation helpers
// ─────────────────────────────────────────────────────────────────────────────

function validatePath(filePath, ctx) {
  const resolved = path.resolve(filePath);
  for (const root of ctx.repoRoots) {
    if (resolved.startsWith(root.path + '/') || resolved === root.path) {
      return { valid: true, repoName: root.name };
    }
  }
  return { valid: false, repoName: null };
}

function pathError(file, ctx, startMs) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          success: false,
          summary: 'Path rejected: not under any known repo root',
          details: [`${file} is not within any of ${ctx.repoRoots.length} registered repo roots`],
          suggested_action: 'Ensure the file path is absolute and within a registered repository',
          duration_ms: Date.now() - startMs,
        }),
      },
    ],
    isError: true,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// curate_diagram / register_diagram helper: generate consolidated snapshot
// Wraps the shared orchestrator function to add writingNow tracking so the
// chokidar watcher does not re-index the file while it is being written.
// ─────────────────────────────────────────────────────────────────────────────

async function generateDiagramSnapshot(db) {
  const snapshotPath = path.join(ROOT, 'docs/diagrams/DIAGRAM-REGISTRY.md');
  writingNow.add(snapshotPath);
  try {
    return await _generateDiagramSnapshot(db, ROOT);
  } finally {
    setTimeout(() => writingNow.delete(snapshotPath), 2000);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool 0: list_repos — Enumerate indexed repositories
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'list_repos',
  {
    description:
      'List every indexed repository with its document count. Call this first to discover valid ' +
      '`repo` values for the other tools — repository names are exact (e.g. "FigmailAPP", not "FigmailApp").',
    inputSchema: {},
  },
  async () => {
    try {
      const repositories = listRepositories(db);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                total: repositories.length,
                total_documents: repositories.reduce((sum, r) => sum + r.documents, 0),
                repositories,
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 1: search_docs — Full-text search via FTS5
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'search_docs',
  {
    description:
      'Full-text search across all DocuMind-indexed documentation. Returns ranked results with path, repository, classification, and content snippet. Use this to find existing docs before creating new ones.',
    inputSchema: {
      query: z.string().describe('Search query string'),
      repo: z.string().optional().describe('Filter by repository name'),
      category: z.string().optional().describe('Filter by category (e.g. api, guide, readme)'),
      classification: z
        .string()
        .optional()
        .describe('Filter by classification prefix (e.g. reference, decision, guide)'),
      limit: z.number().int().min(1).max(100).default(20).describe('Maximum results (1-100)'),
    },
  },
  async ({ query, repo, category, classification, limit }) => {
    try {
      const match = toFtsQuery(query);
      if (!match) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ total: 0, results: [] }, null, 2) }],
        };
      }
      const conditions = ['documents_fts MATCH ?'];
      const params = [match];

      const resolution = resolveRepository(db, repo);
      if (!resolution.ok) return repoError(resolution);
      const repository = resolution.repository;

      if (repository) {
        conditions.push('d.repository = ?');
        params.push(repository);
      }
      if (category) {
        conditions.push('d.category = ?');
        params.push(category);
      }
      if (classification) {
        conditions.push("d.classification LIKE ? || '%'");
        params.push(classification);
      }

      params.push(limit);

      const sql = `
        SELECT d.id, d.path, d.repository, d.filename, d.category, d.classification,
               snippet(documents_fts, 3, '[', ']', '...', 32) as snippet
        FROM documents_fts
        JOIN documents d ON documents_fts.rowid = d.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY rank LIMIT ?
      `;

      const results = db.prepare(sql).all(...params);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ total: results.length, results }, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 2: get_related — Document relationship graph traversal
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'get_related',
  {
    description:
      'Get documents related to a given document ID via graph traversal. Supports reverse traversal to find documents that reference this one. ' +
      '`doc_id` is the integer `id` of a row in the documents table — obtain one from the `id` field of a search_docs or check_existing result ' +
      '(IDs are sparse and non-contiguous, so do not guess small numbers). ' +
      'An empty result means that document has no edges in the chosen direction — retry with direction:"both" before concluding there are none.',
    inputSchema: {
      doc_id: z
        .number()
        .int()
        .describe('Document ID (documents.id) to traverse from — get it from search_docs results'),
      hops: z.number().int().min(1).max(3).default(2).describe('Maximum traversal depth (1-3)'),
      direction: z
        .enum(['forward', 'reverse', 'both'])
        .default('forward')
        .describe('Traversal direction: forward (outgoing), reverse (incoming), both'),
    },
  },
  async ({ doc_id, hops, direction }) => {
    try {
      const results = findRelated(db, doc_id, hops, direction);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { doc_id, hops, total: results.length, related: results },
              null,
              2
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 3: get_keywords — TF-IDF keyword cloud
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'get_keywords',
  {
    description:
      'Get TF-IDF keyword cloud. Filter by repository and/or keyword category (technology, action, topic). Returns keywords ranked by score.',
    inputSchema: {
      repo: z.string().optional().describe('Filter by repository name'),
      category: z
        .enum(['technology', 'action', 'topic'])
        .optional()
        .describe('Keyword category filter'),
      limit: z.number().int().min(1).max(200).default(50).describe('Maximum results (1-200)'),
    },
  },
  async ({ repo, category, limit }) => {
    try {
      const conditions = [];
      const params = [];

      const resolution = resolveRepository(db, repo);
      if (!resolution.ok) return repoError(resolution);
      const repository = resolution.repository;

      if (repository) {
        conditions.push('d.repository = ?');
        params.push(repository);
      }
      if (category) {
        conditions.push('k.category = ?');
        params.push(category);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit);

      const sql = `
        SELECT k.keyword, k.category, k.score, d.repository, d.path
        FROM keywords k JOIN documents d ON k.document_id = d.id
        ${whereClause}
        ORDER BY k.score DESC LIMIT ?
      `;

      const results = db.prepare(sql).all(...params);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ total: results.length, keywords: results }, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 4: get_tree — Folder hierarchy for a repository
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'get_tree',
  {
    description:
      'Get folder hierarchy for a repository. Returns classified folder structure with document counts and folder types. ' +
      'Repository names are matched case-insensitively; use list_repos to see indexed repositories. ' +
      'If the hierarchy has not been analyzed yet, it is built on demand.',
    inputSchema: {
      repo: z.string().describe('Repository name (required). Case-insensitive; see list_repos.'),
      refresh: z
        .boolean()
        .default(false)
        .describe('Re-analyze the folder hierarchy from disk even if cached rows exist.'),
    },
  },
  async ({ repo, refresh }) => {
    try {
      const resolution = resolveRepository(db, repo);
      if (!resolution.ok) return repoError(resolution);
      const repository = resolution.repository;

      const read = () =>
        db
          .prepare('SELECT * FROM folder_nodes WHERE repository = ? ORDER BY depth, path')
          .all(repository);

      let nodes = refresh ? [] : read();
      let analyzed = false;

      // Lazily populate folder_nodes. Previously this tool was a pure read of a
      // table nothing ever wrote (analyzeRepo was not wired into any scan), so
      // it returned {total:0, tree:[]} forever for every repository.
      if (nodes.length === 0) {
        await analyzeRepo(db, repository);
        nodes = read();
        analyzed = true;
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                repository,
                ...(resolution.corrected ? { resolved_from: repo } : {}),
                total: nodes.length,
                analyzed_on_demand: analyzed,
                tree: nodes,
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 5: check_existing — Check if docs covering a topic already exist
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'check_existing',
  {
    description:
      'Check whether documentation covering a topic already exists. Returns existence boolean, confidence score, and matching documents. ' +
      'Use before creating new docs to avoid duplication. ' +
      'Pass a single topic via `query`, OR several via `topics` (each is checked independently and reported per topic). ' +
      'Repository names are matched case-insensitively; see list_repos.',
    inputSchema: {
      query: z.string().optional().describe('A single topic or subject to check for'),
      topics: z
        .array(z.string())
        .optional()
        .describe('Several topics to check independently, e.g. ["MongoDB","emailing","MJML"]'),
      repo: z
        .string()
        .optional()
        .describe('Limit check to a specific repository (case-insensitive)'),
      threshold: z
        .number()
        .min(0)
        .max(1)
        .default(0.5)
        .describe('Confidence threshold for existence (0-1, default 0.5)'),
    },
  },
  async ({ query, topics, repo, threshold }) => {
    try {
      const terms = [...(topics ?? []), ...(query ? [query] : [])]
        .map(t => String(t).trim())
        .filter(Boolean);

      if (terms.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: 'Provide `query` (a string) or `topics` (an array of strings).',
              }),
            },
          ],
          isError: true,
        };
      }

      const resolution = resolveRepository(db, repo);
      if (!resolution.ok) return repoError(resolution);
      const repository = resolution.repository;

      /**
       * Runs the FTS existence check for one topic.
       * @param {string} term
       */
      const checkOne = term => {
        const conditions = ['documents_fts MATCH ?'];
        // Quote the term so FTS5 treats it as a phrase — an unescaped topic
        // containing operators (e.g. "auth AND (x)") would otherwise raise an
        // FTS5 syntax error instead of simply not matching.
        const params = [toFtsPhrase(term)];

        if (repository) {
          conditions.push('d.repository = ?');
          params.push(repository);
        }

        params.push(10);

        const sql = `
        SELECT d.id, d.path, d.repository, d.filename, d.category,
               rank,
               snippet(documents_fts, 3, '[', ']', '...', 32) as snippet
        FROM documents_fts
        JOIN documents d ON documents_fts.rowid = d.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY rank LIMIT ?
      `;

        const rows = db.prepare(sql).all(...params);

        const matches = rows.map(row => {
          // FTS5 rank is negative float; closer to 0 = more relevant
          const score = Math.max(0, Math.min(1, 1 - Math.abs(row.rank) / 20));
          return { ...row, confidence: score };
        });

        const topScore = matches.length > 0 ? matches[0].confidence : 0;

        return {
          query: term,
          exists: topScore >= threshold,
          confidence: topScore,
          matches: matches.map(({ rank: _rank, ...m }) => m),
        };
      };

      const results = terms.map(checkOne);
      const single = results.length === 1 ? results[0] : null;

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                // Single-topic calls keep the original flat shape for compatibility.
                ...(single ?? {
                  topics: terms,
                  exists: results.some(r => r.exists),
                  confidence: Math.max(...results.map(r => r.confidence)),
                  results,
                }),
                threshold,
                ...(repository ? { repository } : {}),
                ...(resolution.corrected ? { resolved_from: repo } : {}),
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 6: get_diagrams — Diagram registry
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'get_diagrams',
  {
    description:
      'Get diagram registry. Filter by repository and/or stale status. Returns diagram names, URLs, and staleness information.',
    inputSchema: {
      repo: z.string().optional().describe('Filter by repository name'),
      stale_only: z.boolean().default(false).describe('Return only stale diagrams'),
      limit: z.number().int().min(1).max(100).default(50).describe('Maximum results (1-100)'),
    },
  },
  async ({ repo, stale_only, limit }) => {
    try {
      const conditions = [];
      const params = [];

      const resolution = resolveRepository(db, repo);
      if (!resolution.ok) return repoError(resolution);
      const repository = resolution.repository;

      if (repository) {
        conditions.push('repository = ?');
        params.push(repository);
      }
      if (stale_only) {
        conditions.push('stale = 1');
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit);

      const sql = `
        SELECT *,
               COALESCE(curated_url, figjam_url, NULL) as active_url,
               CASE WHEN stale = 1 THEN 1 ELSE 0 END as is_stale
        FROM diagrams
        ${whereClause}
        ORDER BY generated_at DESC
        LIMIT ?
      `;

      const results = db.prepare(sql).all(...params);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ total: results.length, diagrams: results }, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 7: get_similarities — Similar/duplicate document pairs (MCPI-01)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'get_similarities',
  {
    description:
      'Get similar or duplicate document pairs with similarity scores. Returns document paths, repositories, similarity scores, and deviation types. Filter by repository and/or minimum score threshold.',
    inputSchema: {
      repo: z
        .string()
        .optional()
        .describe('Filter to pairs where at least one doc is in this repository'),
      min_score: z
        .number()
        .min(0)
        .max(1)
        .default(0.7)
        .describe('Minimum similarity score threshold (0-1)'),
      include_reviewed: z.boolean().default(false).describe('Include already-reviewed pairs'),
      limit: z.number().int().min(1).max(100).default(50).describe('Maximum results (1-100)'),
    },
  },
  async ({ repo, min_score, include_reviewed, limit }) => {
    try {
      const conditions = ['cs.similarity_score >= ?'];
      const params = [min_score];

      const resolution = resolveRepository(db, repo);
      if (!resolution.ok) return repoError(resolution);
      const repository = resolution.repository;

      if (repository) {
        conditions.push('(d1.repository = ? OR d2.repository = ?)');
        params.push(repository, repository);
      }
      if (!include_reviewed) {
        conditions.push('cs.reviewed = 0');
      }

      params.push(limit);

      const sql = `
        SELECT d1.path as doc1_path, d1.repository as doc1_repo,
               d2.path as doc2_path, d2.repository as doc2_repo,
               cs.similarity_score, cs.deviation_type, cs.reviewed,
               cs.notes, cs.detected_at
        FROM content_similarities cs
        JOIN documents d1 ON cs.doc1_id = d1.id
        JOIN documents d2 ON cs.doc2_id = d2.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY cs.similarity_score DESC
        LIMIT ?
      `;

      const pairs = db.prepare(sql).all(...params);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ total: pairs.length, pairs }, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 8: get_deviations — Convention deviations across documentation (MCPI-02)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'get_deviations',
  {
    description:
      'Get convention deviations detected across documentation. Returns deviation type, severity, affected document path, and description. Covers all 5 types: content_drift, structure_change, rule_violation, version_mismatch, metadata_inconsistency.',
    inputSchema: {
      repo: z.string().optional().describe('Filter by repository name'),
      deviation_type: z
        .enum([
          'content_drift',
          'structure_change',
          'rule_violation',
          'version_mismatch',
          'metadata_inconsistency',
        ])
        .optional()
        .describe('Filter by deviation type'),
      severity: z
        .enum(['critical', 'major', 'minor', 'info'])
        .optional()
        .describe('Filter by severity level'),
      include_resolved: z.boolean().default(false).describe('Include resolved deviations'),
      limit: z.number().int().min(1).max(200).default(50).describe('Maximum results (1-200)'),
    },
  },
  async ({ repo, deviation_type, severity, include_resolved, limit }) => {
    try {
      const conditions = [];
      const params = [];

      const resolution = resolveRepository(db, repo);
      if (!resolution.ok) return repoError(resolution);
      const repository = resolution.repository;

      if (repository) {
        conditions.push('d.repository = ?');
        params.push(repository);
      }
      if (deviation_type) {
        conditions.push('dev.deviation_type = ?');
        params.push(deviation_type);
      }
      if (severity) {
        conditions.push('dev.severity = ?');
        params.push(severity);
      }
      if (!include_resolved) {
        conditions.push('dev.resolved_at IS NULL');
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(limit);

      const sql = `
        SELECT dev.id, dev.deviation_type, dev.severity, dev.description,
               dev.detected_at, dev.resolved_at, dev.resolution_action,
               d.path as file_path, d.repository,
               rd.path as related_doc_path
        FROM deviations dev
        JOIN documents d ON dev.document_id = d.id
        LEFT JOIN documents rd ON dev.related_doc_id = rd.id
        ${whereClause}
        ORDER BY
          CASE dev.severity
            WHEN 'critical' THEN 1
            WHEN 'major' THEN 2
            WHEN 'minor' THEN 3
            ELSE 4
          END,
          dev.detected_at DESC
        LIMIT ?
      `;

      const deviations = db.prepare(sql).all(...params);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ total: deviations.length, deviations }, null, 2),
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 9: index_file — Re-index a single markdown file (MCPW-01)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'index_file',
  {
    description:
      'Re-index a single markdown file after editing. Updates search index, summary, classification, and tags. Use after modifying a doc to keep DocuMind in sync.',
    inputSchema: {
      file: z.string().describe('Absolute path to the markdown file to index'),
    },
  },
  async ({ file }) => {
    const startMs = Date.now();
    try {
      const { valid, repoName } = validatePath(file, ctx);
      if (!valid) return pathError(file, ctx, startMs);

      await indexMarkdown(db, file, repoName, ctx);
      db.prepare("INSERT INTO documents_fts(documents_fts) VALUES('rebuild')").run();

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              summary: `Indexed ${path.basename(file)}`,
              details: [{ file, repository: repoName, action: 'updated' }],
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              summary: err.message,
              suggested_action: 'Check that the file exists and is valid markdown',
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 10: lint_file — Lint a markdown file (MCPW-02)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'lint_file',
  {
    description:
      'Lint a markdown file using DocuMind markdownlint config. Returns issues with line numbers, rule codes, and fixability. Read-only — does not modify the file. Use before fix_file to preview changes.',
    inputSchema: {
      file: z.string().describe('Absolute path to the markdown file to lint'),
    },
  },
  async ({ file }) => {
    const startMs = Date.now();
    try {
      const { valid } = validatePath(file, ctx);
      if (!valid) return pathError(file, ctx, startMs);

      const content = await fs.readFile(file, 'utf-8');
      const issues = await lintContent(file, content);
      const fixableCount = issues.filter(i => i.fixable).length;

      persistLintIssues(db, file, issues);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              summary: `${issues.length} issues found (${fixableCount} auto-fixable)`,
              issues: issues.map(({ ruleNames: _ruleNames, ...issue }) => issue),
              total: issues.length,
              fixable_count: fixableCount,
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              summary: err.message,
              suggested_action: 'Check that the file exists and is readable',
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 11: fix_file — Auto-fix markdown issues (MCPW-03)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'fix_file',
  {
    description:
      'Auto-fix markdown issues in a file. Applies markdownlint auto-fixes (trailing spaces, tabs, etc.) plus custom DocuMind fixes (code block languages, bold-italic conversion). Re-indexes the file after fixing.',
    inputSchema: {
      file: z.string().describe('Absolute path to the markdown file to fix'),
    },
  },
  async ({ file }) => {
    const startMs = Date.now();
    try {
      const { valid, repoName } = validatePath(file, ctx);
      if (!valid) return pathError(file, ctx, startMs);

      const content = await fs.readFile(file, 'utf-8');

      // Runs markdownlint auto-fixes and the regex passes to convergence, so a
      // pass that undoes an earlier pass gets corrected rather than shipped.
      const result = await fixContent(file, content);
      const linesChanged = countChangedLines(content, result.content);

      if (result.changed) {
        await fs.writeFile(file, result.content, 'utf-8');
        await indexMarkdown(db, file, repoName, ctx);
        db.prepare("INSERT INTO documents_fts(documents_fts) VALUES('rebuild')").run();
      }

      // Record what survived the fixer — these are the issues needing a human.
      persistLintIssues(db, file, result.residualIssues, result.fixesApplied.join(', ') || null);

      const residualFixable = result.residualIssues.filter(i => i.fixable);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              result.changed
                ? {
                    success: true,
                    summary: `Fixed ${path.basename(file)} — ${result.fixesApplied.length} fix type(s) applied in ${result.iterations} pass(es)`,
                    fixes_applied: result.fixesApplied,
                    file,
                    lines_changed: linesChanged,
                    iterations: result.iterations,
                    converged: result.converged,
                    residual_issues: result.residualIssues.length,
                    residual_fixable: residualFixable.length,
                    ...(result.converged
                      ? {}
                      : {
                          warning: `Did not converge after ${result.iterations} passes — fix rules may be in conflict`,
                        }),
                    duration_ms: Date.now() - startMs,
                  }
                : {
                    success: true,
                    summary: `No fixes needed for ${path.basename(file)}`,
                    fixes_applied: [],
                    file,
                    lines_changed: 0,
                    iterations: result.iterations,
                    converged: result.converged,
                    residual_issues: result.residualIssues.length,
                    duration_ms: Date.now() - startMs,
                  }
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              summary: err.message,
              suggested_action: 'Check that the file exists and is writable',
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 12: trigger_scan — Trigger documentation scan (MCPW-04)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'trigger_scan',
  {
    description:
      'Trigger a documentation scan across repositories. Incremental (default) scans only changed files. Full re-indexes everything. Optionally limit to a single repo.',
    inputSchema: {
      mode: z.enum(['incremental', 'full']).default('incremental').describe('Scan mode'),
      repo: z.string().optional().describe('Limit scan to a single repository name'),
    },
  },
  async ({ mode, repo }) => {
    const startMs = Date.now();
    try {
      const result = await runScan(db, ctx, { mode, repo: repo || null });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              summary: `${mode} scan complete: ${result.added} added, ${result.updated} updated`,
              details: [result],
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              summary: err.message,
              suggested_action: 'Check DocuMind daemon logs for details',
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 13: curate_diagram — Set curated FigJam URL and propagate (MCPW-05)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'curate_diagram',
  {
    description:
      'Set a curated FigJam URL for a diagram and propagate the URL change across all repository markdown files. Regenerates the consolidated diagram registry snapshot. Changes are left unstaged for review.',
    inputSchema: {
      name: z.string().describe('Diagram name from the diagrams table (use get_diagrams to find)'),
      curated_url: z.string().url().describe('New curated FigJam URL to set for this diagram'),
    },
  },
  async ({ name, curated_url: curatedUrl }) => {
    const startMs = Date.now();
    try {
      const relinkResult = relinkDiagram(db, name, curatedUrl);

      if (!relinkResult) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: false,
                summary: 'Diagram not found',
                suggested_action: 'Use get_diagrams to find valid diagram names',
                duration_ms: Date.now() - startMs,
              }),
            },
          ],
          isError: true,
        };
      }

      const { oldUrl } = relinkResult;

      const propagated = oldUrl
        ? await propagateRelinkAllRepos(db, oldUrl, curatedUrl, REGISTRY_PATH)
        : {};

      const propagatedFileCount = Object.values(propagated).reduce(
        (sum, files) => sum + files.length,
        0
      );

      const snapshotPath = await generateDiagramSnapshot(db);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              summary: `Diagram '${name}' curated — URL propagated to ${propagatedFileCount} file(s)`,
              details: {
                diagram: name,
                old_url: oldUrl,
                new_url: curatedUrl,
                propagated,
              },
              snapshot_written: snapshotPath,
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              summary: err.message,
              suggested_action: 'Check that the diagram exists and the URL is valid',
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 14: register_diagram — Register a new diagram from .mmd file (DIAG-02)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'register_diagram',
  {
    description:
      'Register a new diagram in the DocuMind database from a .mmd (Mermaid) file. Auto-detects diagram type from content. Use this after generating a new diagram to track it in the registry.',
    inputSchema: {
      mermaid_path: z.string().describe('Absolute path to the .mmd file'),
      name: z.string().describe('Human-readable diagram name (e.g. "DocuMind Architecture")'),
      repository: z.string().describe('Repository name the diagram belongs to (e.g. "DocuMind")'),
      figjam_url: z.string().url().optional().describe('FigJam URL if already generated'),
    },
  },
  async ({ mermaid_path: mermaidPath, name, repository, figjam_url: figjamUrl }) => {
    const startMs = Date.now();
    try {
      // Validate file exists
      try {
        await fs.access(mermaidPath);
      } catch {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: false,
                error: `File not found: ${mermaidPath}`,
              }),
            },
          ],
          isError: true,
        };
      }

      // Read .mmd content
      const content = await fs.readFile(mermaidPath, 'utf-8');

      // Auto-detect diagram type from the source's opening keyword.
      //
      // diagrams.diagram_type carries a closed CHECK constraint, so a correctly
      // detected type the schema does not list (notably 'er', and any Mermaid
      // keyword kept verbatim) would fail the INSERT with SQLITE_CONSTRAINT_CHECK.
      // Until the enum is widened, fall back to the previous behaviour and say so,
      // which is a wrong label rather than a failed registration. Remove the
      // clamp once the constraint allows the full set (DISPATCH-160, step 4).
      const detected = detectDiagramType(content);
      const diagramType = DIAGRAM_TYPES_ALLOWED.has(detected) ? detected : 'flowchart';
      if (diagramType !== detected) {
        console.warn(
          `[mcp-server] register_diagram: detected "${detected}" for ${name}, but the ` +
            `diagrams.diagram_type CHECK constraint does not allow it — stored as "flowchart". ` +
            `Widen the constraint to record it correctly.`
        );
      }

      // Compute SHA-256 source hash
      const { createHash } = await import('crypto');
      const sourceHash = createHash('sha256').update(content).digest('hex');

      // Check for existing diagram with same name + repository
      const existing = db
        .prepare('SELECT id, source_hash FROM diagrams WHERE name = ? AND repository = ?')
        .get(name, repository);

      let action;
      let diagramId;

      if (existing) {
        if (existing.source_hash === sourceHash) {
          action = 'unchanged';
          diagramId = existing.id;
        } else {
          // diagram_type was omitted here, so a row kept whatever type it was
          // first given even after the source changed type (DISPATCH-160).
          db.prepare(
            'UPDATE diagrams SET diagram_type = ?, source_hash = ?, mermaid_path = ?, stale = 0, generated_at = ? WHERE id = ?'
          ).run(diagramType, sourceHash, mermaidPath, new Date().toISOString(), existing.id);
          action = 'updated';
          diagramId = existing.id;
        }
      } else {
        const result = db
          .prepare(
            `INSERT INTO diagrams
              (diagram_type, name, mermaid_path, figjam_url, repository, generated_at, source_hash, stale)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0)`
          )
          .run(
            diagramType,
            name,
            mermaidPath,
            figjamUrl || null,
            repository,
            new Date().toISOString(),
            sourceHash
          );
        action = 'created';
        diagramId = result.lastInsertRowid;
      }

      // Regenerate the snapshot
      const snapshotPath = await generateDiagramSnapshot(db);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              action,
              diagram_id: diagramId,
              name,
              diagram_type: diagramType,
              repository,
              mermaid_path: mermaidPath,
              source_hash: sourceHash,
              snapshot_written: snapshotPath,
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              error: err.message,
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 16: translate_file — EN↔FR translation via DeepL (MD-04)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'translate_file',
  {
    description:
      'Translate a markdown file into a sibling <name>.<lang>.md via DeepL. Opt-in: the source must carry `translate: fr` in its frontmatter unless force is set. Code blocks, inline code, URLs, file paths, and wikilinks are preserved byte-for-byte. Re-running is a no-op until the source changes.',
    inputSchema: {
      file: z.string().describe('Absolute path to the source markdown file'),
      lang: z
        .string()
        .optional()
        .describe(
          'Target language code, e.g. "fr". Defaults to the frontmatter `translate` value.'
        ),
      force: z
        .boolean()
        .optional()
        .describe(
          'Translate even without a frontmatter opt-in, and re-translate an unchanged source'
        ),
      dry_run: z.boolean().optional().describe('Report what would happen without writing the file'),
    },
  },
  async ({ file, lang, force, dry_run }) => {
    const startMs = Date.now();
    try {
      const { valid, repoName } = validatePath(file, ctx);
      if (!valid) return pathError(file, ctx, startMs);

      const result = await translateFile(file, { lang, force, dryRun: dry_run });

      // Index the translation so it is searchable alongside its source
      if (result.status === 'translated' && !dry_run) {
        await indexMarkdown(db, result.target, repoName, ctx);
        db.prepare("INSERT INTO documents_fts(documents_fts) VALUES('rebuild')").run();
      }

      const summaries = {
        translated: `Translated to ${path.basename(result.target ?? '')} (${result.chars} chars)`,
        unchanged: 'Already up to date — source unchanged since last translation',
        skipped: result.reason,
        unavailable: result.reason,
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: result.status !== 'unavailable',
              summary: summaries[result.status],
              ...result,
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              summary: err.message,
              suggested_action:
                'Check DEEPL_API_KEY is set and the file has valid frontmatter. Never paste the key into a document.',
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Tool 17: restyle_draft — Tier 2 opt-in prose restyling (MD-05)
// ─────────────────────────────────────────────────────────────────────────────
server.registerTool(
  'restyle_draft',
  {
    description:
      "Restyle a document's prose into a target voice. Two-step and never automatic: call without `restyled` to get the style brief and source, then call again with the rewritten markdown to save it. Always writes to a <name>.draft.md sibling — the source is never modified — and lints the draft before accepting it.",
    inputSchema: {
      file: z.string().describe('Absolute path to the source markdown file'),
      style: z
        .string()
        .describe(
          'Target style: casual, marketing, didactic, tutorial, short, series, expert, newbie'
        ),
      humour: z.enum(['none', 'light']).optional().describe('Humour level. Defaults to none.'),
      restyled: z
        .string()
        .optional()
        .describe('The rewritten markdown. Omit on the first call to receive the brief.'),
    },
  },
  async ({ file, style, humour, restyled }) => {
    const startMs = Date.now();
    try {
      const { valid } = validatePath(file, ctx);
      if (!valid) return pathError(file, ctx, startMs);

      if (restyled != null) {
        const saved = await writeDraft(file, restyled);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                summary: saved.clean
                  ? `Draft written to ${path.basename(saved.draft)} — lint clean`
                  : `Draft written to ${path.basename(saved.draft)} — ${saved.issues.length} lint issue(s) to resolve`,
                ...saved,
                source_unchanged: true,
                duration_ms: Date.now() - startMs,
              }),
            },
          ],
        };
      }

      const brief = await buildRestyleBrief(file, { style, humour });
      if (!brief.ok) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: false,
                summary: brief.reason,
                available_styles: availableStyles(),
                duration_ms: Date.now() - startMs,
              }),
            },
          ],
          isError: true,
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              summary: `Restyle brief for ${path.basename(file)} → ${style}. Rewrite the prose, then call again with \`restyled\`.`,
              ...brief,
              next_step:
                'Rewrite `content` following `instruction`, `constraints`, and `humour`. Then call restyle_draft again with the same file and style plus the rewritten markdown in `restyled`.',
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: false,
              summary: err.message,
              duration_ms: Date.now() - startMs,
            }),
          },
        ],
        isError: true,
      };
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// Start transport — mode determined by DOCUMIND_MCP_MODE env var
// ─────────────────────────────────────────────────────────────────────────────

if (MCP_MODE === 'stdio') {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.log('[mcp-server] DocuMind MCP ready (stdio)');
} else if (MCP_MODE === 'http') {
  // --- Auth (shared with the daemon REST API — see daemon/bearer-auth.mjs) ---
  const VALID_TOKENS = parseTokens(MCP_TOKEN, 'MCP', 'DOCUMIND_MCP_TOKEN');
  const bearerAuthMiddleware = createBearerAuth({
    tokens: VALID_TOKENS,
    label: 'MCP',
    jsonRpc: true,
  });

  // --- CORS middleware for /mcp (browser-based MCP clients) ---
  const CORS_ORIGINS = MCP_CORS_ORIGINS
    ? MCP_CORS_ORIGINS.split(',')
        .map(o => o.trim())
        .filter(Boolean)
    : [];

  function corsMiddleware(req, res, next) {
    const origin = req.headers.origin;
    if (CORS_ORIGINS.length === 0 || !origin) return next();
    if (CORS_ORIGINS.includes('*') || CORS_ORIGINS.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, Mcp-Session-Id, MCP-Protocol-Version'
      );
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  }

  // --- Import Express app from server.mjs ---
  // server.mjs already exports { app, db, server } and is running on port 9000.
  // We add /mcp routes to the existing app.
  const { app } = await import('./server.mjs');

  // --- Mount StreamableHTTPServerTransport ---
  const { StreamableHTTPServerTransport } =
    await import('@modelcontextprotocol/sdk/server/streamableHttp.js');

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless — no session tracking
  });

  await server.connect(transport);

  // Mount routes: CORS first, then auth, then transport handler
  app.use('/mcp', corsMiddleware);

  app.post('/mcp', bearerAuthMiddleware, async (req, res) => {
    await transport.handleRequest(req, res, req.body);
  });

  app.get('/mcp', bearerAuthMiddleware, async (req, res) => {
    await transport.handleRequest(req, res);
  });

  app.delete('/mcp', bearerAuthMiddleware, async (req, res) => {
    await transport.handleRequest(req, res);
  });

  console.log('[mcp-server] DocuMind MCP ready (http on /mcp)');
} else {
  console.error(
    `[MCP] Invalid DOCUMIND_MCP_MODE "${MCP_MODE}". Must be "stdio" or "http". Exiting.`
  );
  process.exit(1);
}
