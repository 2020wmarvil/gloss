import type { RewindSeed } from './rewind'
// SQLite persistence (node:sqlite). For agents that share their sessions, the log is a
// cache of the agent's own copy; threads and the rest are Gloss's own (SPEC → Shared sessions).
import { DatabaseSync } from 'node:sqlite'
import type { SearchRequest, SearchResponse, SearchResult } from '../shared/search'
import { sameFolder } from '../shared/paths'
import type { Anchor, Attachment, Device, Finding, Message, Plan, PlanEntry, Session, Thread, ToolCall, TurnOutcome } from '../shared/types'
import { DEFAULT_PROFILE_ID } from '../shared/profiles'

// Append-only. Each entry upgrades the schema by one version (PRAGMA user_version).
const MIGRATIONS: (string | ((db: DatabaseSync) => void))[] = [
  `
  CREATE TABLE sessions (
    id             TEXT PRIMARY KEY,
    agent_id       TEXT NOT NULL,
    acp_session_id TEXT NOT NULL,
    cwd            TEXT NOT NULL,
    title          TEXT NOT NULL,
    created_at     INTEGER NOT NULL
  );
  CREATE TABLE messages (
    id             TEXT PRIMARY KEY,
    session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq            INTEGER NOT NULL,
    role           TEXT NOT NULL,
    text           TEXT NOT NULL,
    wire_text      TEXT,
    thread_id      TEXT,
    acp_message_id TEXT,
    UNIQUE (session_id, seq)
  );
  CREATE TABLE tool_calls (
    id          TEXT NOT NULL,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_seq INTEGER NOT NULL,
    thread_id   TEXT,
    title       TEXT NOT NULL,
    kind        TEXT,
    status      TEXT NOT NULL,
    content     TEXT,
    PRIMARY KEY (session_id, id)
  );
  `,
  `
  CREATE TABLE threads (
    id                TEXT PRIMARY KEY,
    session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    anchor_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    anchor            TEXT NOT NULL,
    created_at        INTEGER NOT NULL
  );
  CREATE INDEX threads_by_session ON threads (session_id);
  `,
  `
  ALTER TABLE sessions ADD COLUMN model TEXT;
  ALTER TABLE messages ADD COLUMN attachments TEXT;
  CREATE TABLE projects (
    path     TEXT PRIMARY KEY,
    added_at INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE messages ADD COLUMN steered INTEGER;
  `,
  `
  CREATE TABLE deleted_agent_sessions (
    agent_id       TEXT NOT NULL,
    acp_session_id TEXT NOT NULL,
    PRIMARY KEY (agent_id, acp_session_id)
  );
  `,
  `
  ALTER TABLE messages ADD COLUMN created_at INTEGER;
  CREATE TABLE plans (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    thread_id  TEXT,
    entries    TEXT NOT NULL
  );
  CREATE INDEX plans_by_session ON plans (session_id);
  `,
  // Sessions made before shared sessions keep their titles: the agent's doesn't replace them.
  `
  ALTER TABLE sessions ADD COLUMN title_set INTEGER;
  ALTER TABLE sessions ADD COLUMN synced_at TEXT;
  UPDATE sessions SET title_set = 1;
  `,
  `
  ALTER TABLE sessions ADD COLUMN effort TEXT;
  `,
  `
  ALTER TABLE messages ADD COLUMN outcome TEXT;
  `,
  `
  CREATE VIRTUAL TABLE message_search USING fts5(body, tokenize='unicode61');
  CREATE VIRTUAL TABLE tool_search USING fts5(body, tokenize='unicode61');
  INSERT INTO message_search(rowid, body) SELECT rowid, text FROM messages;
  INSERT INTO tool_search(rowid, body)
    SELECT t.rowid, t.title || char(10) || COALESCE((SELECT group_concat(value, char(10)) FROM json_tree(t.content) WHERE type = 'text' AND key IN ('text', 'oldText', 'newText', 'path', 'uri')), '') FROM tool_calls t;
  CREATE TRIGGER message_search_insert AFTER INSERT ON messages BEGIN
    INSERT INTO message_search(rowid, body) VALUES (new.rowid, new.text);
  END;
  CREATE TRIGGER message_search_update AFTER UPDATE OF text ON messages BEGIN
    DELETE FROM message_search WHERE rowid = old.rowid;
    INSERT INTO message_search(rowid, body) VALUES (new.rowid, new.text);
  END;
  CREATE TRIGGER message_search_delete AFTER DELETE ON messages BEGIN
    DELETE FROM message_search WHERE rowid = old.rowid;
  END;
  CREATE TRIGGER tool_search_insert AFTER INSERT ON tool_calls BEGIN
    INSERT INTO tool_search(rowid, body) VALUES (new.rowid, new.title || char(10) || COALESCE((SELECT group_concat(value, char(10)) FROM json_tree(new.content) WHERE type = 'text' AND key IN ('text', 'oldText', 'newText', 'path', 'uri')), ''));
  END;
  CREATE TRIGGER tool_search_update AFTER UPDATE OF title, content ON tool_calls BEGIN
    DELETE FROM tool_search WHERE rowid = old.rowid;
    INSERT INTO tool_search(rowid, body) VALUES (new.rowid, new.title || char(10) || COALESCE((SELECT group_concat(value, char(10)) FROM json_tree(new.content) WHERE type = 'text' AND key IN ('text', 'oldText', 'newText', 'path', 'uri')), ''));
  END;
  CREATE TRIGGER tool_search_delete AFTER DELETE ON tool_calls BEGIN
    DELETE FROM tool_search WHERE rowid = old.rowid;
  END;
  `,
  // Review sessions: line anchors have no message, so the column becomes nullable (a rebuild in SQLite).
  `
  ALTER TABLE sessions ADD COLUMN review_base TEXT;
  CREATE TABLE threads_new (
    id                TEXT PRIMARY KEY,
    session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    anchor_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    anchor            TEXT NOT NULL,
    created_at        INTEGER NOT NULL,
    finding           TEXT,
    resolved_at       INTEGER
  );
  INSERT INTO threads_new (id, session_id, anchor_message_id, anchor, created_at)
    SELECT id, session_id, anchor_message_id, anchor, created_at FROM threads ORDER BY rowid;
  DROP TABLE threads;
  ALTER TABLE threads_new RENAME TO threads;
  CREATE INDEX threads_by_session ON threads (session_id);
  `,
  // Version 11 was also used for handoffs on dev. Inspect the schema so databases
  // from either branch gain review support without discarding their existing data.
  (db) => {
    const sessions = db.prepare('PRAGMA table_info(sessions)').all()
    if (!sessions.some((c) => c.name === 'review_base')) {
      db.exec('ALTER TABLE sessions ADD COLUMN review_base TEXT')
    }
    const threads = db.prepare('PRAGMA table_info(threads)').all()
    const hasFinding = threads.some((c) => c.name === 'finding')
    const hasResolvedAt = threads.some((c) => c.name === 'resolved_at')
    const anchorRequired = threads.some((c) => c.name === 'anchor_message_id' && c.notnull === 1)
    if (hasFinding && hasResolvedAt && !anchorRequired) return
    db.exec(`
      CREATE TABLE threads_new (
        id                TEXT PRIMARY KEY,
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        anchor_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
        anchor            TEXT NOT NULL,
        created_at        INTEGER NOT NULL,
        finding           TEXT,
        resolved_at       INTEGER
      );
      INSERT INTO threads_new (id, session_id, anchor_message_id, anchor, created_at, finding, resolved_at)
        SELECT id, session_id, anchor_message_id, anchor, created_at,
          ${hasFinding ? 'finding' : 'NULL'}, ${hasResolvedAt ? 'resolved_at' : 'NULL'}
        FROM threads ORDER BY rowid;
      DROP TABLE threads;
      ALTER TABLE threads_new RENAME TO threads;
      CREATE INDEX threads_by_session ON threads (session_id);
    `)
  },
  // The commit a review compares with its base; null for the working tree.
  `
  ALTER TABLE sessions ADD COLUMN review_head TEXT;
  `,
  // Retain migration 14 for databases that ran the removed handoff feature.
  (db) => {
    if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'handoff')) db.exec('ALTER TABLE sessions ADD COLUMN handoff TEXT')
  },
  // The session's permission mode, and Gloss's auto-approval for agents without a bypass mode (SPEC → Permission modes).
  // Checks the schema: tests rewind databases to older versions without dropping later columns.
  addPermissionColumns,
  // Version 15 was also used by the worktree WIP branch, so databases it opened skipped the one above.
  addPermissionColumns,
  // A review nothing was sent in yet (SPEC → Review sessions).
  (db) => {
    if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'draft')) db.exec('ALTER TABLE sessions ADD COLUMN draft INTEGER')
  },
  `CREATE TABLE IF NOT EXISTS session_rewinds (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    prefix_entries INTEGER NOT NULL,
    context TEXT
  );`,
  // Remove codex-acp's synthetic MCP startup reports, including their search rows
  // (via the delete trigger). Retained rewind prefixes count log entries.
  (db) => {
    const rewinds = db.prepare(`SELECT r.session_id, r.prefix_entries FROM session_rewinds r
      JOIN sessions s ON s.id = r.session_id WHERE s.agent_id = 'codex'`).all()
    const entries = db.prepare(`SELECT seq, 0 AS diagnostic FROM messages WHERE session_id = ?
      UNION ALL SELECT message_seq AS seq, id GLOB 'mcp_startup.*' AS diagnostic FROM tool_calls WHERE session_id = ?
      UNION ALL SELECT seq, 0 AS diagnostic FROM plans WHERE session_id = ? ORDER BY seq LIMIT ?`)
    const update = db.prepare('UPDATE session_rewinds SET prefix_entries = ? WHERE session_id = ?')
    for (const r of rewinds) {
      const retained = entries.all(r.session_id, r.session_id, r.session_id, r.prefix_entries)
      const removed = retained.filter((e) => e.diagnostic === 1).length
      if (removed) update.run(Number(r.prefix_entries) - removed, r.session_id)
    }
    db.exec(`DELETE FROM tool_calls WHERE id GLOB 'mcp_startup.*'
      AND session_id IN (SELECT id FROM sessions WHERE agent_id = 'codex')`)
  },
  // Paired phones (SPEC → Remote and mobile). Only the token's SHA-256 is kept.
  `CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    push_subscription TEXT
  );`,
  // Worktrees (SPEC → Worktrees): a session's project when it works in another folder,
  // and the worktrees Gloss created (only those are removed without asking).
  (db) => {
    if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'project')) db.exec('ALTER TABLE sessions ADD COLUMN project TEXT')
    db.exec(`CREATE TABLE IF NOT EXISTS worktrees (
      path TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      branch TEXT,
      created_at INTEGER NOT NULL
    )`)
  },
  // Fork threads (SPEC → Fork threads): a thread's own session, a fork of its parent's,
  // which goes with the thread.
  (db) => {
    const columns = db.prepare('PRAGMA table_info(sessions)').all()
    if (!columns.some((c) => c.name === 'fork_session')) db.exec('ALTER TABLE sessions ADD COLUMN fork_session TEXT')
    if (!columns.some((c) => c.name === 'fork_thread')) db.exec('ALTER TABLE sessions ADD COLUMN fork_thread TEXT REFERENCES threads(id) ON DELETE CASCADE')
    db.exec('CREATE INDEX IF NOT EXISTS sessions_by_fork_thread ON sessions (fork_thread)')
  },
  // A session's latest activity (sessions' active_at) without reading its messages' rows,
  // whose text and images can be large.
  'CREATE INDEX IF NOT EXISTS messages_by_session_time ON messages (session_id, created_at);',
  // The composers' history from an index, without reading user messages' rows (SPEC → Performance).
  "CREATE INDEX IF NOT EXISTS messages_history ON messages (role, text, created_at) WHERE role = 'user';",
  // Sent images' data out of the messages' rows, so a log reads without it (SPEC → Performance).
  // `attachments` keeps each image with empty `data`.
  (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS message_images (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      idx        INTEGER NOT NULL,
      data       TEXT NOT NULL,
      PRIMARY KEY (message_id, idx)
    )`)
    const insert = db.prepare('INSERT OR REPLACE INTO message_images (message_id, idx, data) VALUES (?, ?, ?)')
    const update = db.prepare('UPDATE messages SET attachments = ? WHERE id = ?')
    for (const r of db.prepare(`SELECT id, attachments FROM messages WHERE attachments LIKE '%"kind":"image"%'`).all()) {
      const attachments = JSON.parse(r.attachments as string) as Attachment[]
      attachments.forEach((a, i) => {
        if (a.kind === 'image' && a.data) insert.run(r.id as string, i, a.data)
      })
      update.run(JSON.stringify(withoutImageData(attachments)), r.id as string)
    }
  },
  // An incognito session: sealed off from the machine (SPEC → Incognito chats).
  (db) => {
    if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'incognito')) db.exec('ALTER TABLE sessions ADD COLUMN incognito INTEGER')
  },
  // Profiles (SPEC → Profiles): NULL is Default, which everything before them belongs to.
  (db) => {
    if (!db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'profile')) db.exec('ALTER TABLE sessions ADD COLUMN profile TEXT')
    if (!db.prepare('PRAGMA table_info(projects)').all().some((c) => c.name === 'profile')) db.exec('ALTER TABLE projects ADD COLUMN profile TEXT')
  }
]

/** Attachments as stored in `messages`: images without their data (it's in `message_images`). */
function withoutImageData(attachments: Attachment[]): Attachment[] {
  return attachments.map((a) => (a.kind === 'image' && a.data ? { ...a, data: '' } : a))
}

function addPermissionColumns(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(sessions)').all()
  if (!columns.some((c) => c.name === 'mode')) db.exec('ALTER TABLE sessions ADD COLUMN mode TEXT')
  if (!columns.some((c) => c.name === 'auto_approve')) db.exec('ALTER TABLE sessions ADD COLUMN auto_approve INTEGER')
}

type Row = Record<string, unknown>

function toSession(r: Row): Session {
  return {
    id: r.id as string,
    agentId: r.agent_id as string,
    acpSessionId: r.acp_session_id as string,
    cwd: r.cwd as string,
    title: r.title as string,
    ...(r.title_set ? { titleSet: true as const } : {}),
    createdAt: Number(r.created_at),
    activeAt: r.active_at != null ? Number(r.active_at) : Number(r.created_at),
    ...(r.model != null ? { model: r.model as string } : {}),
    ...(r.effort != null ? { effort: r.effort as string } : {}),
    ...(r.mode != null ? { mode: r.mode as string } : {}),
    ...(r.auto_approve != null ? { autoApprove: Number(r.auto_approve) === 1 } : {}),
    ...(r.incognito ? { incognito: true as const } : {}),
    ...(r.synced_at != null ? { syncedAt: r.synced_at as string } : {}),
    ...(r.review_base != null
      ? {
          review: { baseRef: r.review_base as string, ...(r.review_head != null ? { headRef: r.review_head as string } : {}) },
          openThreads: Number(r.open_threads)
        }
      : {}),
    ...(r.draft ? { draft: true as const } : {}),
    ...(r.project != null ? { project: r.project as string } : {}),
    ...(r.profile != null && r.profile !== DEFAULT_PROFILE_ID ? { profile: r.profile as string } : {}),
    ...(r.fork_thread != null ? { forkOf: { sessionId: r.fork_session as string, threadId: r.fork_thread as string } } : {})
  }
}

/** Sessions with the time of their newest message, and how many line threads are unresolved. */
const SESSIONS = `SELECT s.*,
  (SELECT MAX(m.created_at) FROM messages m WHERE m.session_id = s.id) AS active_at,
  (SELECT COUNT(*) FROM threads t WHERE t.session_id = s.id AND t.resolved_at IS NULL AND t.anchor_message_id IS NULL) AS open_threads
  FROM sessions s`

/** Messages with their images' data put back from `message_images` rows. */
function withImages(messages: Message[], rows: { message_id: string; idx: number; data: string }[]): Message[] {
  if (rows.length === 0) return messages
  const data = new Map(rows.map((r) => [`${r.message_id} ${Number(r.idx)}`, r.data]))
  return messages.map((m) => !m.attachments?.some((a) => a.kind === 'image') ? m : {
    ...m,
    attachments: m.attachments.map((a, i) => a.kind === 'image' ? { ...a, data: data.get(`${m.id} ${i}`) ?? a.data } : a)
  })
}

/** A message with its images left out (`deferred`), for a view that loads them as it shows them. */
function deferred(m: Message): Message {
  return !m.attachments?.some((a) => a.kind === 'image') ? m : {
    ...m,
    attachments: m.attachments.map((a) => (a.kind === 'image' ? { ...a, data: '', deferred: true as const } : a))
  }
}

function toMessage(r: Row): Message {
  const m: Message = {
    id: r.id as string,
    sessionId: r.session_id as string,
    seq: Number(r.seq),
    role: r.role as Message['role'],
    text: r.text as string,
    threadId: (r.thread_id as string | null) ?? null
  }
  if (r.wire_text != null) m.wireText = r.wire_text as string
  if (r.acp_message_id != null) m.acpMessageId = r.acp_message_id as string
  if (r.attachments != null) m.attachments = JSON.parse(r.attachments as string) as Attachment[]
  if (r.steered) m.steered = true
  if (r.created_at != null) m.createdAt = Number(r.created_at)
  if (r.outcome != null) m.outcome = r.outcome as TurnOutcome
  return m
}

function toToolCall(r: Row): ToolCall {
  const t: ToolCall = {
    id: r.id as string,
    sessionId: r.session_id as string,
    messageSeq: Number(r.message_seq),
    threadId: (r.thread_id as string | null) ?? null,
    title: r.title as string,
    status: r.status as string
  }
  if (r.kind != null) t.kind = r.kind as string
  if (r.content != null) t.content = JSON.parse(r.content as string)
  return t
}

function toPlan(r: Row): Plan {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    seq: Number(r.seq),
    threadId: (r.thread_id as string | null) ?? null,
    entries: JSON.parse(r.entries as string) as PlanEntry[]
  }
}

function toThread(r: Row): Thread {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    anchorMessageId: (r.anchor_message_id as string | null) ?? null,
    anchor: JSON.parse(r.anchor as string) as Anchor,
    ...(r.finding != null ? { finding: JSON.parse(r.finding as string) as Finding } : {}),
    ...(r.resolved_at != null ? { resolvedAt: Number(r.resolved_at) } : {}),
    ...(r.fork_session_id != null ? { fork: { sessionId: r.fork_session_id as string } } : {}),
    createdAt: Number(r.created_at)
  }
}

/** Threads with their fork's session, if they run in one. */
const THREADS = `SELECT t.*, (SELECT f.id FROM sessions f WHERE f.fork_thread = t.id) AS fork_session_id FROM threads t`

/** How long streamed text may wait before it is written (SPEC → Performance). */
export const TEXT_FLUSH_MS = 1000

export class Store {
  private readonly connection: DatabaseSync
  /** Streamed messages' latest text, not written yet: message id → text. */
  private readonly pendingText = new Map<string, string>()
  private flushTimer: ReturnType<typeof setTimeout> | undefined

  constructor(path: string) {
    this.connection = new DatabaseSync(path)
    this.connection.exec('PRAGMA foreign_keys = ON')
    if (path !== ':memory:') {
      // NORMAL is safe in WAL mode: a crash of Gloss loses nothing; a power cut, at most the last commits.
      this.connection.exec('PRAGMA journal_mode = WAL')
      this.connection.exec('PRAGMA synchronous = NORMAL')
    }
    this.migrate()
  }

  /** The connection, with streamed text written first, so every statement sees it. */
  private get db(): DatabaseSync {
    if (this.pendingText.size > 0) this.flushText()
    return this.connection
  }

  /** Writes the streamed text waiting in memory, in one transaction. */
  flushText(): void {
    clearTimeout(this.flushTimer)
    this.flushTimer = undefined
    if (this.pendingText.size === 0) return
    const update = this.connection.prepare('UPDATE messages SET text = ? WHERE id = ?')
    const pending = [...this.pendingText]
    this.pendingText.clear()
    // Inside `transaction`, the writes join it: a BEGIN here would fail.
    if (this.connection.isTransaction) {
      for (const [id, text] of pending) update.run(text, id)
      return
    }
    this.connection.exec('BEGIN')
    try {
      for (const [id, text] of pending) update.run(text, id)
      this.connection.exec('COMMIT')
    } catch (err) {
      this.connection.exec('ROLLBACK')
      throw err
    }
  }

  private migrate(): void {
    const { user_version } = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number
    }
    for (let v = user_version; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN')
      try {
        const migration = MIGRATIONS[v]
        if (typeof migration === 'string') this.db.exec(migration)
        else migration(this.db)
        this.db.exec(`PRAGMA user_version = ${v + 1}`)
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }
    }
  }

  close(): void {
    this.flushText()
    this.connection.close()
  }

  /** Runs `fn` in one transaction. */
  transaction<T>(fn: () => T): T {
    // Text streamed before it is written outside; text queued by `fn` is written inside.
    this.db.exec('BEGIN')
    try {
      const result = fn()
      this.flushText()
      this.connection.exec('COMMIT')
      return result
    } catch (err) {
      // Text queued by `fn` goes with the rest of it.
      this.pendingText.clear()
      if (this.connection.isTransaction) this.connection.exec('ROLLBACK')
      throw err
    }
  }

  // Sessions

  /** Most recent activity first. */
  /** The sessions to list: not fork threads' own sessions, unless `forks`. */
  listSessions(options: { forks?: boolean } = {}): Session[] {
    return this.db
      .prepare(`${SESSIONS} ${options.forks ? '' : 'WHERE s.fork_thread IS NULL'} ORDER BY COALESCE(active_at, s.created_at) DESC, s.created_at DESC`)
      .all()
      .map((r) => toSession(r as Row))
  }

  /** The sessions of the session's fork threads. */
  listForks(sessionId: string): Session[] {
    return this.db
      .prepare(`${SESSIONS} WHERE s.fork_session = ? ORDER BY s.created_at`)
      .all(sessionId)
      .map((r) => toSession(r as Row))
  }

  getSession(id: string): Session | undefined {
    const r = this.db.prepare(`${SESSIONS} WHERE s.id = ?`).get(id)
    return r ? toSession(r as Row) : undefined
  }

  insertSession(s: Session): void {
    this.db
      .prepare(
        'INSERT INTO sessions (id, agent_id, acp_session_id, cwd, title, created_at, title_set, review_base, review_head, draft, project, fork_session, fork_thread, incognito, profile) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        s.id,
        s.agentId,
        s.acpSessionId,
        s.cwd,
        s.title,
        s.createdAt,
        s.titleSet ? 1 : null,
        s.review?.baseRef ?? null,
        s.review?.headRef ?? null,
        s.draft ? 1 : null,
        s.project ?? null,
        s.forkOf?.sessionId ?? null,
        s.forkOf?.threadId ?? null,
        s.incognito ? 1 : null,
        s.profile && s.profile !== DEFAULT_PROFILE_ID ? s.profile : null
      )
  }

  // Worktrees Gloss created (SPEC → Worktrees)

  addWorktree(w: { path: string; project: string; branch: string | null; createdAt: number }): void {
    this.db.prepare('INSERT OR REPLACE INTO worktrees (path, project, branch, created_at) VALUES (?, ?, ?, ?)')
      .run(w.path, w.project, w.branch, w.createdAt)
  }

  setWorktreeBranch(path: string, branch: string): void {
    this.db.prepare('UPDATE worktrees SET branch = ? WHERE path = ?').run(branch, path)
  }

  listWorktrees(): { path: string; project: string; branch: string | null; createdAt: number }[] {
    return this.db.prepare('SELECT * FROM worktrees ORDER BY created_at').all().map((r) => ({
      path: r.path as string,
      project: r.project as string,
      branch: (r.branch as string | null) ?? null,
      createdAt: Number(r.created_at)
    }))
  }

  deleteWorktree(path: string): void {
    this.db.prepare('DELETE FROM worktrees WHERE path = ?').run(path)
  }

  getSessionByAcpId(agentId: string, acpSessionId: string): Session | undefined {
    const r = this.db
      .prepare(`${SESSIONS} WHERE s.agent_id = ? AND s.acp_session_id = ?`)
      .get(agentId, acpSessionId)
    return r ? toSession(r as Row) : undefined
  }

  /** Deletes the session with its messages, tool calls and threads. */
  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
  }

  /** `syncedAt: null` forgets it. */
  updateSession(
    id: string,
    patch: Partial<Pick<Session, 'acpSessionId' | 'title' | 'titleSet' | 'model' | 'effort' | 'mode' | 'autoApprove' | 'review'>> & {
      /** false turns incognito off. */
      incognito?: boolean
      syncedAt?: string | null
      /** false lists a draft review. */
      draft?: false
    }
  ): Session {
    if (patch.draft === false) this.db.prepare('UPDATE sessions SET draft = NULL WHERE id = ?').run(id)
    if (patch.acpSessionId !== undefined) {
      this.db
        .prepare('UPDATE sessions SET acp_session_id = ? WHERE id = ?')
        .run(patch.acpSessionId, id)
    }
    if (patch.title !== undefined) {
      this.db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(patch.title, id)
    }
    if (patch.titleSet !== undefined) {
      this.db.prepare('UPDATE sessions SET title_set = ? WHERE id = ?').run(patch.titleSet ? 1 : null, id)
    }
    if (patch.model !== undefined) {
      this.db.prepare('UPDATE sessions SET model = ? WHERE id = ?').run(patch.model, id)
    }
    if (patch.effort !== undefined) {
      this.db.prepare('UPDATE sessions SET effort = ? WHERE id = ?').run(patch.effort, id)
    }
    if (patch.mode !== undefined) {
      this.db.prepare('UPDATE sessions SET mode = ? WHERE id = ?').run(patch.mode, id)
    }
    if (patch.autoApprove !== undefined) {
      this.db.prepare('UPDATE sessions SET auto_approve = ? WHERE id = ?').run(patch.autoApprove ? 1 : 0, id)
    }
    if (patch.incognito !== undefined) {
      this.db.prepare('UPDATE sessions SET incognito = ? WHERE id = ?').run(patch.incognito ? 1 : null, id)
    }
    if (patch.syncedAt !== undefined) {
      this.db.prepare('UPDATE sessions SET synced_at = ? WHERE id = ?').run(patch.syncedAt, id)
    }
    if (patch.review !== undefined) {
      this.db
        .prepare('UPDATE sessions SET review_base = ?, review_head = ? WHERE id = ?')
        .run(patch.review.baseRef, patch.review.headRef ?? null, id)
    }
    const s = this.getSession(id)
    if (!s) throw new Error(`No session ${id}`)
    return s
  }

  /** Next position in the session's log. Messages, tool calls and plans share one sequence. */
  nextSeq(sessionId: string): number {
    const r = this.db
      .prepare(
        `SELECT MAX(s) AS m FROM (
           SELECT seq AS s FROM messages WHERE session_id = ?
           UNION ALL
           SELECT message_seq AS s FROM tool_calls WHERE session_id = ?
           UNION ALL
           SELECT seq AS s FROM plans WHERE session_id = ?)`
      )
      .get(sessionId, sessionId, sessionId) as { m: number | null }
    return r.m == null ? 0 : Number(r.m) + 1
  }

  /** Literal words (AND), or a phrase in double quotes. User input is never FTS syntax. */
  search(request: SearchRequest): SearchResponse {
    if (!request || typeof request.query !== 'string' || request.query.length > 1000 ||
        !['session', 'project', 'all'].includes(request.scope) ||
        !['all', 'user', 'agent', 'tool'].includes(request.kind)) throw new Error('Invalid search')
    if (request.scope === 'session' && typeof request.sessionId !== 'string') throw new Error('Search needs a session')
    if (request.scope === 'project' && (typeof request.cwd !== 'string' || !request.cwd.trim())) throw new Error('Search needs a project')
    const terms = (request.query.match(/"[^"]+"|[^\s"]+/gu) ?? []).filter((term) => /[\p{L}\p{N}]/u.test(term))
    const query = terms.map((term) => '"' + term.replace(/^"|"$/g, '').replace(/"/g, '""') + '"').join(' AND ')
    if (!query || !/[\p{L}\p{N}]/u.test(query)) return { results: [], more: false }
    // A fork thread's messages are in its own session (SPEC → Fork threads).
    const sessionIds = request.scope === 'session'
      ? (this.db.prepare('SELECT id FROM sessions WHERE id = ? OR fork_session = ?').all(request.sessionId!, request.sessionId!) as { id: string }[]).map((s) => s.id)
      : request.scope === 'project'
      ? (this.db.prepare('SELECT id, cwd FROM sessions').all() as { id: string; cwd: string }[])
        .filter((s) => sameFolder(s.cwd, request.cwd!)).map((s) => s.id)
      : null
    if (sessionIds?.length === 0) return { results: [], more: false }
    const scopeSql = (alias: string): string => sessionIds ? ` AND ${alias}.session_id IN (${sessionIds.map(() => '?').join(',')})` : ''
    const parts: string[] = []
    const args: string[] = []
    if (request.kind !== 'tool') {
      parts.push(`SELECT m.id, m.session_id, m.thread_id, m.role AS kind,
        snippet(message_search, 0, char(1), char(2), '...', 32) AS snippet, rank AS score
        FROM message_search JOIN messages m ON m.rowid = message_search.rowid
        WHERE message_search MATCH ? ${scopeSql('m')}
        ${request.kind === 'all' ? '' : 'AND m.role = ?'}`)
      args.push(query, ...(sessionIds ?? []))
      if (request.kind !== 'all') args.push(request.kind)
    }
    if (request.kind === 'all' || request.kind === 'tool') {
      parts.push(`SELECT t.id, t.session_id, t.thread_id, 'tool' AS kind,
        snippet(tool_search, 0, char(1), char(2), '...', 32) AS snippet, rank AS score
        FROM tool_search JOIN tool_calls t ON t.rowid = tool_search.rowid
        WHERE tool_search MATCH ? ${scopeSql('t')}`)
      args.push(query, ...(sessionIds ?? []))
    }
    // A fork's session found as its thread of the parent; what it inherited isn't searched twice.
    const rows = this.db.prepare(`SELECT r.*, s.id AS shown_session, s.title, s.cwd, th.anchor FROM (${parts.join(' UNION ALL ')}) r
      JOIN sessions own ON own.id = r.session_id JOIN sessions s ON s.id = COALESCE(own.fork_session, own.id)
      LEFT JOIN threads th ON th.id = r.thread_id
      WHERE own.fork_thread IS NULL OR own.fork_thread = r.thread_id
      ORDER BY r.score, s.created_at DESC, r.id LIMIT 101`).all(...args) as Row[]
    const results: SearchResult[] = rows.slice(0, 100).map((r) => ({
      id: r.id as string, sessionId: r.shown_session as string, sessionTitle: r.title as string,
      cwd: r.cwd as string, threadId: r.thread_id as string | null,
      threadQuote: r.anchor ? (JSON.parse(r.anchor as string) as Anchor).text : null,
      kind: r.kind as SearchResult['kind'], snippet: r.snippet as string
    }))
    return { results, more: rows.length > 100 }
  }

  // Messages

  insertMessage(m: Message): void {
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, seq, role, text, wire_text, thread_id, acp_message_id, attachments, steered, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        m.id,
        m.sessionId,
        m.seq,
        m.role,
        m.text,
        m.wireText ?? null,
        m.threadId,
        m.acpMessageId ?? null,
        m.attachments ? JSON.stringify(withoutImageData(m.attachments)) : null,
        m.steered ? 1 : null,
        m.createdAt ?? null
      )
    const images = this.db.prepare('INSERT INTO message_images (message_id, idx, data) VALUES (?, ?, ?)')
    m.attachments?.forEach((a, i) => {
      if (a.kind === 'image' && a.data) images.run(m.id, i, a.data)
    })
  }

  deleteMessage(id: string): void {
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(id)
  }

  /**
   * A streamed message's text so far. Kept in memory and written at most every TEXT_FLUSH_MS,
   * or before the next statement: rewriting (and reindexing) the whole text per chunk grew with its length.
   */
  updateMessageText(id: string, text: string): void {
    this.pendingText.set(id, text)
    this.flushTimer ??= setTimeout(() => this.flushText(), TEXT_FLUSH_MS)
    this.flushTimer.unref?.()
  }

  setMessageOutcome(id: string, outcome: TurnOutcome): void {
    this.db.prepare('UPDATE messages SET outcome = ? WHERE id = ?').run(outcome, id)
  }

  /**
   * Gives the session's log the order of `entries` (seq 0, 1, …). Every message
   * of the session must be in it. Entries not stored yet are inserted by `insert`
   * once their seq is free.
   */
  resequence(
    sessionId: string,
    entries: ({ kind: 'message' | 'toolCall' | 'plan'; id: string } | { insert(seq: number): void })[]
  ): void {
    // Out of the way first: messages' seqs are unique.
    this.db.prepare('UPDATE messages SET seq = -1 - seq WHERE session_id = ?').run(sessionId)
    const message = this.db.prepare('UPDATE messages SET seq = ? WHERE id = ?')
    const toolCall = this.db.prepare('UPDATE tool_calls SET message_seq = ? WHERE session_id = ? AND id = ?')
    const plan = this.db.prepare('UPDATE plans SET seq = ? WHERE id = ?')
    entries.forEach((e, seq) => {
      if ('insert' in e) e.insert(seq)
      else if (e.kind === 'message') message.run(seq, e.id)
      else if (e.kind === 'toolCall') toolCall.run(seq, sessionId, e.id)
      else plan.run(seq, e.id)
    })
  }

  /** Removes the session's messages, tool calls, plans and threads (to rebuild them). */
  clearLog(sessionId: string): void {
    this.db.prepare('DELETE FROM session_rewinds WHERE session_id = ?').run(sessionId)
    this.db.prepare('DELETE FROM plans WHERE session_id = ?').run(sessionId)
    this.db.prepare('DELETE FROM threads WHERE session_id = ?').run(sessionId)
    this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId)
    this.db.prepare('DELETE FROM tool_calls WHERE session_id = ?').run(sessionId)
  }

  /** Remove the selected user message and everything after it, including anchored threads. */
  truncateLog(sessionId: string, seq: number, at?: number): void {
    this.db.prepare('DELETE FROM plans WHERE session_id = ? AND seq >= ?').run(sessionId, seq)
    this.db.prepare('DELETE FROM tool_calls WHERE session_id = ? AND message_seq >= ?').run(sessionId, seq)
    this.db.prepare('DELETE FROM messages WHERE session_id = ? AND seq >= ?').run(sessionId, seq)
    if (at !== undefined) this.db.prepare('DELETE FROM threads WHERE session_id = ? AND anchor_message_id IS NULL AND created_at > ?').run(sessionId, at)
  }

  /** Records a rewind made by an older Gloss (see RewindSeed); for tests of those sessions. */
  rewindLog(sessionId: string, seq: number, prefixEntries: number, seed: RewindSeed | null, at?: number): void {
    this.truncateLog(sessionId, seq, at)
    this.db.prepare(`INSERT INTO session_rewinds (session_id, prefix_entries, context) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET prefix_entries = excluded.prefix_entries, context = excluded.context`)
      .run(sessionId, prefixEntries, seed ? JSON.stringify(seed) : null)
  }

  updateMessageAcpId(id: string, acpMessageId: string): void {
    this.db.prepare('UPDATE messages SET acp_message_id = ? WHERE id = ?').run(acpMessageId, id)
  }

  rewindState(sessionId: string): { prefixEntries: number; context: RewindSeed | null } | null {
    const row = this.db.prepare('SELECT prefix_entries, context FROM session_rewinds WHERE session_id = ?').get(sessionId)
    return row ? { prefixEntries: Number(row.prefix_entries), context: row.context ? JSON.parse(row.context as string) as RewindSeed : null } : null
  }

  rewindContextSent(sessionId: string): void {
    this.db.prepare('UPDATE session_rewinds SET context = NULL WHERE session_id = ?').run(sessionId)
  }

  /**
   * The session's messages in order. `images: false` leaves sent images' data out (`deferred`,
   * empty `data`): a window loads each as it shows it (`imageData`).
   */
  listMessages(sessionId: string, options: { images?: boolean } = {}): Message[] {
    const messages = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq')
      .all(sessionId)
      .map((r) => toMessage(r as Row))
    if (options.images === false) return messages.map(deferred)
    const rows = this.db
      .prepare('SELECT i.message_id, i.idx, i.data FROM message_images i JOIN messages m ON m.id = i.message_id WHERE m.session_id = ?')
      .all(sessionId) as { message_id: string; idx: number; data: string }[]
    return withImages(messages, rows)
  }

  getMessage(id: string): Message | undefined {
    const r = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id)
    return r ? this.withImages(toMessage(r as Row)) : undefined
  }

  /** A sent image's data (base64), or undefined if the message has no image there. */
  imageData(messageId: string, index: number): string | undefined {
    const r = this.db.prepare('SELECT data FROM message_images WHERE message_id = ? AND idx = ?').get(messageId, index)
    return r ? (r.data as string) : undefined
  }

  private withImages(m: Message): Message {
    if (!m.attachments?.some((a) => a.kind === 'image')) return m
    const rows = this.db.prepare('SELECT message_id, idx, data FROM message_images WHERE message_id = ?').all(m.id) as { message_id: string; idx: number; data: string }[]
    return withImages([m], rows)[0]
  }

  /**
   * The text of the user's messages in every session, newest first, each once (at its
   * latest use): the composers' history (SPEC → Composer → History).
   */
  messageHistory(limit = 500): string[] {
    const rows = this.db
      .prepare(
        "SELECT text FROM messages WHERE role = 'user' AND text <> '' GROUP BY text ORDER BY MAX(COALESCE(created_at, 0)) DESC, MAX(rowid) DESC LIMIT ?"
      )
      .all(limit) as { text: string }[]
    return rows.map((r) => r.text)
  }

  /** The session's latest user message. */
  lastUserMessage(sessionId: string): Message | undefined {
    const r = this.db
      .prepare("SELECT * FROM messages WHERE session_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1")
      .get(sessionId)
    return r ? this.withImages(toMessage(r as Row)) : undefined
  }

  countUserMessages(sessionId: string): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND role = 'user'")
      .get(sessionId) as { n: number }
    return Number(r.n)
  }

  // Tool calls

  getToolCall(sessionId: string, id: string): ToolCall | undefined {
    const r = this.db
      .prepare('SELECT * FROM tool_calls WHERE session_id = ? AND id = ?')
      .get(sessionId, id)
    return r ? toToolCall(r as Row) : undefined
  }

  upsertToolCall(t: ToolCall): void {
    this.db
      .prepare(
        `INSERT INTO tool_calls (id, session_id, message_seq, thread_id, title, kind, status, content)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id, id) DO UPDATE SET
           title = excluded.title, kind = excluded.kind,
           status = excluded.status, content = excluded.content`
      )
      .run(
        t.id,
        t.sessionId,
        t.messageSeq,
        t.threadId,
        t.title,
        t.kind ?? null,
        t.status,
        t.content === undefined ? null : JSON.stringify(t.content)
      )
  }

  deleteToolCall(sessionId: string, id: string): void {
    this.db.prepare('DELETE FROM tool_calls WHERE session_id = ? AND id = ?').run(sessionId, id)
  }

  listToolCalls(sessionId: string): ToolCall[] {
    return this.db
      .prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY message_seq')
      .all(sessionId)
      .map((r) => toToolCall(r as Row))
  }

  // Plans

  upsertPlan(p: Plan): void {
    this.db
      .prepare(
        `INSERT INTO plans (id, session_id, seq, thread_id, entries) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET entries = excluded.entries`
      )
      .run(p.id, p.sessionId, p.seq, p.threadId, JSON.stringify(p.entries))
  }

  listPlans(sessionId: string): Plan[] {
    return this.db
      .prepare('SELECT * FROM plans WHERE session_id = ? ORDER BY seq')
      .all(sessionId)
      .map((r) => toPlan(r as Row))
  }

  // Agent sessions Gloss deleted (session/delete), in case the agent lists them again

  addDeletedAgentSession(agentId: string, acpSessionId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO deleted_agent_sessions (agent_id, acp_session_id) VALUES (?, ?)')
      .run(agentId, acpSessionId)
  }

  listDeletedAgentSessions(agentId: string): string[] {
    return this.db
      .prepare('SELECT acp_session_id FROM deleted_agent_sessions WHERE agent_id = ?')
      .all(agentId)
      .map((r) => (r as Row).acp_session_id as string)
  }

  // Projects (folders opened in Gloss; folders of sessions count too)

  /** A folder is a project of one profile only (SPEC → Profiles); adding it again keeps its profile. */
  addProject(path: string, addedAt: number, profile: string = DEFAULT_PROFILE_ID): void {
    this.db.prepare('INSERT OR IGNORE INTO projects (path, added_at, profile) VALUES (?, ?, ?)').run(path, addedAt, profile === DEFAULT_PROFILE_ID ? null : profile)
  }

  removeProject(path: string): void {
    this.db.prepare('DELETE FROM projects WHERE path = ?').run(path)
  }

  listProjects(): { path: string; addedAt: number; profile: string }[] {
    return this.db
      .prepare('SELECT * FROM projects ORDER BY added_at DESC')
      .all()
      .map((r) => ({ path: (r as Row).path as string, addedAt: Number((r as Row).added_at), profile: ((r as Row).profile as string | null) ?? DEFAULT_PROFILE_ID }))
  }

  /** The agents Gloss has run sessions of, for adopting their logins into Default (SPEC → Profiles → Upgrading). */
  usedAgents(): string[] {
    return this.db.prepare('SELECT DISTINCT agent_id FROM sessions ORDER BY agent_id').all().map((r) => (r as Row).agent_id as string)
  }

  // Threads

  insertThread(t: Thread): void {
    this.db
      .prepare(
        'INSERT INTO threads (id, session_id, anchor_message_id, anchor, created_at, finding, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        t.id,
        t.sessionId,
        t.anchorMessageId,
        JSON.stringify(t.anchor),
        t.createdAt,
        t.finding ? JSON.stringify(t.finding) : null,
        t.resolvedAt ?? null
      )
  }

  /** Resolves a review thread (`at`), or reopens it (null). */
  setThreadResolved(id: string, at: number | null): void {
    this.db.prepare('UPDATE threads SET resolved_at = ? WHERE id = ?').run(at, id)
  }

  getThread(id: string): Thread | undefined {
    const r = this.db.prepare(`${THREADS} WHERE t.id = ?`).get(id)
    return r ? toThread(r as Row) : undefined
  }

  listThreads(sessionId: string): Thread[] {
    return this.db
      .prepare(`${THREADS} WHERE t.session_id = ? ORDER BY t.created_at, t.rowid`)
      .all(sessionId)
      .map((r) => toThread(r as Row))
  }

  // Devices

  listDevices(): Device[] {
    return this.db.prepare('SELECT * FROM devices ORDER BY created_at, rowid').all().map((r) => toDevice(r as Row))
  }

  insertDevice(d: { id: string; name: string; tokenHash: string; createdAt: number }): void {
    this.db.prepare('INSERT INTO devices (id, name, token_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)')
      .run(d.id, d.name, d.tokenHash, d.createdAt, d.createdAt)
  }

  deviceByTokenHash(tokenHash: string): Device | undefined {
    const r = this.db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(tokenHash)
    return r ? toDevice(r as Row) : undefined
  }

  touchDevice(id: string, at: number): void {
    this.db.prepare('UPDATE devices SET last_used_at = ? WHERE id = ?').run(at, id)
  }

  /** A web push subscription (its JSON), or null when notifications are off. */
  setDevicePush(id: string, subscription: string | null): void {
    this.db.prepare('UPDATE devices SET push_subscription = ? WHERE id = ?').run(subscription, id)
  }

  devicePushSubscriptions(): { id: string; subscription: string }[] {
    return this.db.prepare('SELECT id, push_subscription FROM devices WHERE push_subscription IS NOT NULL').all()
      .map((r) => ({ id: r.id as string, subscription: r.push_subscription as string }))
  }

  deleteDevice(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM devices WHERE id = ?').run(id).changes) > 0
  }
}

function toDevice(r: Row): Device {
  return {
    id: r.id as string,
    name: r.name as string,
    createdAt: Number(r.created_at),
    lastUsedAt: r.last_used_at == null ? null : Number(r.last_used_at),
    notifications: r.push_subscription != null
  }
}
