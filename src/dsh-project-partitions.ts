import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DshMetadataStore } from './metadata.js'

export interface ProjectSnapshot {
  projectId: string
  title: string
  primaryDirectory?: string
  directories: string[]
  environmentId: string
  sessionIds: string[]
  deletedAt?: string
}

export interface WorkspaceRegistry04 {
  list(): readonly any[]
  resolveBySession(id: string): any
  get?(id: string): any
  findByMainDirectory?(directory: string): Promise<readonly any[]>
  environments: { get?(id: string): any; mainDirectory?(id: string): string }
}

type ProjectRow = { project_id: string; namespace: string; title: string; primary_directory: string | null; directories_json: string; deleted_at: string | null }
type SessionRow = { session_id: string; namespace: string; project_id: string | null; committed: number; owner: string | null }
type DomainChange = { domain: string; table: string; key: string; operation: string; value?: any }

export function projectKey(cwd: string | undefined): string {
  const canonical = resolve(cwd ?? process.cwd()).replaceAll('\\', '/').toLowerCase()
  return createHash('sha256').update(canonical).digest('hex').slice(0, 20)
}

/** Maintains host projections independently of WorkspaceEntity's update timing. */
export class DshProjectPartitions {
  private readonly db: DatabaseSync
  private readonly owner = `${process.pid}:${randomUUID()}`
  private readonly projects = new Map<string, ProjectSnapshot>()
  private readonly sessionProjects = new Map<string, string>()
  private readonly boundSessions = new Map<string, SessionRow>()
  private readonly pendingSessions = new Map<string, { namespace: string; count: number }>()
  private readonly checkedSessions = new Set<string>()
  private readonly transientNamespaces = new Set<string>()
  private readonly projectNamespaces = new Map<string, string>()
  private readonly namespaceProjects = new Map<string, string>()
  private readonly environmentProjects = new Map<string, string>()
  private readonly directoryProjects = new Map<string, Set<string>>()
  private readonly pending = new Map<string, Promise<void>>()
  private bindingQueue: Promise<void> = Promise.resolve()
  private closed = false

  constructor(private readonly database: string, private readonly prefix: string, private readonly registry: WorkspaceRegistry04) {
    const metadata = new DshMetadataStore(database)
    metadata.close()
    this.db = new DatabaseSync(database, { timeout: 5000 })
    this.db.exec('PRAGMA busy_timeout = 5000')
    const sessionColumns = this.db.prepare('PRAGMA table_info(stratagate_dsh_session_bindings)').all() as Array<{ name: string }>
    if (!sessionColumns.some(column => column.name === 'owner')) this.db.exec('ALTER TABLE stratagate_dsh_session_bindings ADD COLUMN owner TEXT')
    for (const row of this.db.prepare('SELECT namespace FROM stratagate_dsh_transient_namespaces').all() as Array<{ namespace: string }>) this.transientNamespaces.add(row.namespace)
    for (const row of this.db.prepare('SELECT * FROM stratagate_dsh_project_bindings').all() as unknown as ProjectRow[]) {
      this.projectNamespaces.set(row.project_id, row.namespace)
      this.namespaceProjects.set(row.namespace, row.project_id)
      let directories: string[] = []
      try { directories = JSON.parse(row.directories_json) as string[] } catch { /* retain stored title */ }
      this.projects.set(row.project_id, { projectId: row.project_id, title: row.title, directories, environmentId: '', sessionIds: [],
        ...(row.primary_directory ? { primaryDirectory: row.primary_directory } : {}), ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}) })
    }
    for (const row of this.db.prepare('SELECT * FROM stratagate_dsh_session_bindings WHERE committed = 1').all() as unknown as SessionRow[]) this.boundSessions.set(row.session_id, row)
    for (const workspace of registry.list()) this.captureWorkspace(String(workspace.id), workspace)
  }

  private directoryKey(path: string): string { return resolve(path).replaceAll('\\', '/').toLowerCase() }
  private ownerAlive(owner: string): boolean {
    const pid = Number(owner.split(':')[0])
    if (!Number.isSafeInteger(pid) || pid <= 0) return true
    try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
  }
  private captureWorkspace(id: string, value: any): void {
    const previous = this.projects.get(id)
    if (previous?.primaryDirectory) {
      const key = this.directoryKey(previous.primaryDirectory), projects = this.directoryProjects.get(key)
      projects?.delete(id)
      if (projects?.size === 0) this.directoryProjects.delete(key)
    }
    for (const sessionId of previous?.sessionIds ?? []) {
      if (this.sessionProjects.get(sessionId) === id) this.sessionProjects.delete(sessionId)
      if (!this.boundSessions.has(sessionId)) this.checkedSessions.delete(sessionId)
    }
    if (previous?.environmentId) this.environmentProjects.delete(previous.environmentId)
    const environmentId = String(value.defaultEnvironmentId ?? previous?.environmentId ?? '')
    const environment = (environmentId ? this.registry.environments?.get?.(environmentId) : undefined) ?? value.environment ?? value
    const dirs = (Array.isArray(environment?.resources) ? environment.resources : []).flatMap((r: any) =>
      typeof r === 'string' ? [r] : r?.kind === 'dir' && typeof r.path === 'string' ? [r.path as string] : [])
    const primary = (environmentId ? this.registry.environments?.mainDirectory?.(environmentId) : undefined)
      ?? environment?.mainDirectory ?? dirs[0]
    if (typeof primary === 'string') {
      const index = dirs.indexOf(primary)
      if (index >= 0) dirs.splice(index, 1)
      dirs.unshift(primary)
    }
    const sessionIds = Array.isArray(value.sessionIds) ? value.sessionIds.map(String) : previous?.sessionIds ?? []
    const snapshot: ProjectSnapshot = { projectId: id, title: String(value.title ?? previous?.title ?? ''), environmentId, sessionIds, directories: dirs,
      ...(primary ? { primaryDirectory: primary } : {}) }
    this.projects.set(id, snapshot)
    if (environmentId) this.environmentProjects.set(environmentId, id)
    if (primary) {
      const key = this.directoryKey(primary), set = this.directoryProjects.get(key) ?? new Set<string>()
      set.add(id); this.directoryProjects.set(key, set)
    }
    for (const sessionId of sessionIds) {
      this.sessionProjects.set(sessionId, id)
      if (!this.boundSessions.has(sessionId)) this.checkedSessions.delete(sessionId)
    }
  }

  private persistSnapshot(snapshot: ProjectSnapshot): void {
    const namespace = this.projectNamespaces.get(snapshot.projectId)
    if (!namespace) return
    const now = new Date().toISOString()
    this.db.prepare('UPDATE stratagate_dsh_project_bindings SET title = ?, primary_directory = ?, directories_json = ?, deleted_at = ?, updated_at = ? WHERE project_id = ?')
      .run(snapshot.title, snapshot.primaryDirectory ?? null, JSON.stringify(snapshot.directories), snapshot.deletedAt ?? null, now, snapshot.projectId)
    if (snapshot.title.trim()) this.db.prepare(`INSERT INTO stratagate_dsh_workspaces(namespace, display_name, updated_at) VALUES (?, ?, ?) ON CONFLICT(namespace) DO UPDATE SET display_name=excluded.display_name, updated_at=excluded.updated_at`).run(namespace, snapshot.title, now)
  }

  onDomainChange(change: DomainChange): void {
    if (this.closed || change.domain !== 'workspace') return
    if (change.table === 'workspaces') {
      if (change.operation === 'deleted') {
        const snapshot = this.projects.get(change.key)
        if (!snapshot) return
        for (const id of snapshot.sessionIds) if (this.sessionProjects.get(id) === change.key) this.sessionProjects.delete(id)
        if (snapshot.primaryDirectory) this.directoryProjects.get(this.directoryKey(snapshot.primaryDirectory))?.delete(change.key)
        snapshot.deletedAt = new Date().toISOString()
        this.persistSnapshot(snapshot)
      } else if (change.operation === 'put' && change.value) {
        this.captureWorkspace(change.key, change.value)
        this.persistSnapshot(this.projects.get(change.key)!)
        void this.ensureProjectBinding(change.key).catch(() => {})
      }
    } else if (change.table === 'environments') {
      const id = this.environmentProjects.get(change.key), snapshot = id ? this.projects.get(id) : undefined
      if (!snapshot || change.operation !== 'put') return
      // The domain's committed event value is newer than the entity projection.
      const resources = Array.isArray(change.value?.resources) ? change.value.resources : []
      if (snapshot.primaryDirectory) this.directoryProjects.get(this.directoryKey(snapshot.primaryDirectory))?.delete(snapshot.projectId)
      snapshot.directories = resources.filter((r: any) => r?.kind === 'dir' && typeof r.path === 'string').map((r: any) => r.path)
      if (snapshot.directories[0]) snapshot.primaryDirectory = snapshot.directories[0]
      else delete snapshot.primaryDirectory
      if (snapshot.primaryDirectory) {
        const key = this.directoryKey(snapshot.primaryDirectory), set = this.directoryProjects.get(key) ?? new Set<string>()
        set.add(snapshot.projectId); this.directoryProjects.set(key, set)
      }
      this.persistSnapshot(snapshot)
    }
  }

  async initialize(): Promise<void> {
    for (const project of this.projects.values()) if (!project.deletedAt && project.environmentId) await this.ensureProjectBinding(project.projectId)
  }

  ensureProjectBinding(id: string): Promise<void> {
    if (this.projectNamespaces.has(id)) return Promise.resolve()
    const existing = this.pending.get(id)
    if (existing) return existing
    const operation = this.bindingQueue.then(async () => {
      while (!this.projectNamespaces.has(id)) {
        const snapshot = this.projects.get(id)
        if (!snapshot || snapshot.deletedAt) return
        await this.bind(id)
      }
    })
    this.bindingQueue = operation.catch(() => {})
    this.pending.set(id, operation)
    void operation.finally(() => this.pending.delete(id)).catch(() => {})
    return operation
  }

  private async bind(id: string): Promise<void> {
    if (this.projectNamespaces.has(id)) return
    const snapshot = this.projects.get(id)
    if (!snapshot || snapshot.deletedAt) return
    const dir = snapshot.primaryDirectory
    let namespace = `${this.prefix}:workspace:${id}`
    if (dir) {
      const legacy = `${this.prefix}:project:${projectKey(dir)}`
      const tableExists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_spaces'").get()
      const hasMemory = !!tableExists && !!this.db.prepare('SELECT 1 FROM memory_spaces WHERE namespace = ?').get(legacy)
      const daily = this.database !== ':memory:' && existsSync(join(dirname(resolve(this.database)), 'daily', `ns-${createHash('sha256').update(legacy).digest('hex')}`))
      const claimed = this.db.prepare('SELECT 1 FROM stratagate_dsh_project_bindings WHERE namespace = ?').get(legacy)
      const deletedAtSameDirectory = [...this.projects.values()].some(project => project.deletedAt && project.primaryDirectory && this.directoryKey(project.primaryDirectory) === this.directoryKey(dir))
      let sameDirectory = this.directoryProjects.get(this.directoryKey(dir))?.size ?? 0
      if (this.registry.findByMainDirectory) {
        // Workspace domain writes are emitted before the registry publishes its
        // updated ordering. Keep the just-committed snapshot when that lookup is
        // temporarily behind, while still detecting other registered projects.
        try { sameDirectory = Math.max(sameDirectory, (await this.registry.findByMainDirectory(dir)).length) } catch { sameDirectory = Math.max(2, sameDirectory) }
      }
      let hasMatchingSession = false
      if (sameDirectory > 1 && hasMemory && snapshot.sessionIds.length) {
        const hasBlocks = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='blocks'").get()
        if (hasBlocks) {
          const find = this.db.prepare('SELECT 1 FROM blocks WHERE namespace = ? AND thread_id = ? LIMIT 1')
          hasMatchingSession = snapshot.sessionIds.some(session => !!find.get(legacy, session))
        }
      }
      if ((hasMemory || daily) && !claimed && !this.transientNamespaces.has(legacy) && !deletedAtSameDirectory && (sameDirectory === 1 || hasMatchingSession)) namespace = legacy
    }
    if (snapshot.deletedAt || this.projects.get(id) !== snapshot || snapshot.primaryDirectory !== dir) return
    const now = new Date().toISOString()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const prior = this.db.prepare('SELECT namespace FROM stratagate_dsh_project_bindings WHERE project_id = ?').get(id) as { namespace: string } | undefined
      if (prior) namespace = prior.namespace
      else {
        if (this.db.prepare('SELECT 1 FROM stratagate_dsh_project_bindings WHERE namespace = ?').get(namespace)) namespace = `${this.prefix}:workspace:${id}`
        this.db.prepare('INSERT INTO stratagate_dsh_project_bindings(project_id, namespace, title, primary_directory, directories_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(id, namespace, snapshot.title, snapshot.primaryDirectory ?? null, JSON.stringify(snapshot.directories), now, now)
      }
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    this.projectNamespaces.set(id, namespace); this.namespaceProjects.set(namespace, id)
    this.persistSnapshot(snapshot)
  }

  namespace(sessionId: string, cwd?: string): string {
    const pinned = this.boundSessions.get(sessionId)
    if (pinned) return pinned.namespace
    const pending = this.pendingSessions.get(sessionId)
    if (pending) return pending.namespace
    const id = this.sessionProjects.get(sessionId)
    return (id && this.projectNamespaces.get(id)) || `${this.prefix}:project:${projectKey(cwd)}`
  }

  async ready(sessionId: string): Promise<void> {
    if (this.boundSessions.has(sessionId)) return
    if (!this.checkedSessions.has(sessionId)) {
      const binding = this.db.prepare('SELECT * FROM stratagate_dsh_session_bindings WHERE session_id = ? AND committed = 1').get(sessionId) as unknown as SessionRow | undefined
      if (binding) { this.boundSessions.set(sessionId, binding); return }
      const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('blocks', 'messages')").all() as Array<{ name: string }>
      const found = new Set<string>()
      for (const { name } of tables) {
        const rows = this.db.prepare(`SELECT DISTINCT namespace FROM ${name} WHERE thread_id = ?`).all(sessionId) as Array<{ namespace: string }>
        for (const row of rows) if (row.namespace.startsWith(`${this.prefix}:project:`) || row.namespace.startsWith(`${this.prefix}:workspace:`)) found.add(row.namespace)
      }
      if (found.size > 1) throw new Error(`Session ${sessionId} already has memory in multiple namespaces`)
      if (found.size === 1) {
        const row = this.db.prepare('SELECT * FROM stratagate_dsh_session_bindings WHERE session_id = ?').get(sessionId) as unknown as SessionRow | undefined
        if (row?.owner && row.owner !== this.owner && !this.ownerAlive(row.owner)) {
          this.db.prepare('UPDATE stratagate_dsh_session_bindings SET owner = NULL WHERE session_id = ? AND committed = 0 AND owner = ?').run(sessionId, row.owner)
        }
        this.commit(sessionId, [...found][0]!); return
      }
      this.checkedSessions.add(sessionId)
    }
    for (;;) {
      const id = this.sessionProjects.get(sessionId)
      if (!id) return
      await this.ensureProjectBinding(id)
      if (id === this.sessionProjects.get(sessionId) && this.projectNamespaces.has(id)) return
    }
  }

  reserve(sessionId: string, namespace: string): void {
    const existing = this.boundSessions.get(sessionId)?.namespace ?? this.pendingSessions.get(sessionId)?.namespace
    if (existing && existing !== namespace) throw new Error('Session namespace changed during write')
    if (this.boundSessions.has(sessionId)) return
    const pending = this.pendingSessions.get(sessionId)
    if (pending) { pending.count++; return }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      let row = this.db.prepare('SELECT * FROM stratagate_dsh_session_bindings WHERE session_id = ?').get(sessionId) as unknown as SessionRow | undefined
      if (row?.committed) {
        this.boundSessions.set(sessionId, row)
        if (row.namespace !== namespace) throw new Error('Session already committed in a different namespace')
      } else {
        if (row?.owner && row.owner !== this.owner) {
          if (this.ownerAlive(row.owner)) throw new Error('Session memory is being written by another process; retry after it finishes')
          this.db.prepare('DELETE FROM stratagate_dsh_session_bindings WHERE session_id = ? AND committed = 0 AND owner = ?').run(sessionId, row.owner)
          row = undefined
        }
        if (row && row.namespace !== namespace) throw new Error('Session namespace changed during write')
        this.db.prepare(`INSERT INTO stratagate_dsh_session_bindings(session_id, namespace, project_id, committed, owner, updated_at)
          VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT(session_id) DO UPDATE SET owner=excluded.owner, updated_at=excluded.updated_at WHERE committed=0`)
          .run(sessionId, namespace, this.namespaceProjects.get(namespace) ?? null, this.owner, new Date().toISOString())
        this.pendingSessions.set(sessionId, { namespace, count: 1 })
      }
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  release(sessionId: string): void {
    const pending = this.pendingSessions.get(sessionId)
    if (pending && --pending.count === 0) {
      this.pendingSessions.delete(sessionId)
      if (!this.boundSessions.has(sessionId)) {
        const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('blocks', 'messages')").all() as Array<{ name: string }>
        const written = tables.some(({ name }) => !!this.db.prepare(`SELECT 1 FROM ${name} WHERE namespace = ? AND thread_id = ? LIMIT 1`).get(pending.namespace, sessionId))
        if (written) this.commit(sessionId, pending.namespace)
        else this.db.prepare('DELETE FROM stratagate_dsh_session_bindings WHERE session_id = ? AND committed = 0 AND owner = ?').run(sessionId, this.owner)
      }
    }
    if (!this.boundSessions.has(sessionId) && !this.pendingSessions.has(sessionId)) this.checkedSessions.delete(sessionId)
  }

  noteTemporaryNamespace(namespace: string): void {
    if (!namespace.startsWith(`${this.prefix}:project:`) || this.namespaceProjects.has(namespace) || this.transientNamespaces.has(namespace)) return
    const table = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_spaces'").get()
    const exists = table && this.db.prepare('SELECT 1 FROM memory_spaces WHERE namespace=?').get(namespace)
    const daily = this.database !== ':memory:' && existsSync(join(dirname(resolve(this.database)), 'daily', `ns-${createHash('sha256').update(namespace).digest('hex')}`))
    if (!exists && !daily) {
      this.db.prepare('INSERT OR IGNORE INTO stratagate_dsh_transient_namespaces(namespace, created_at) VALUES (?, ?)').run(namespace, new Date().toISOString())
      this.transientNamespaces.add(namespace)
    }
  }

  commit(sessionId: string, namespace: string): void {
    const current = this.boundSessions.get(sessionId)
    if (current) {
      if (current.namespace !== namespace) throw new Error('Session namespace changed while committing')
      return
    }
    const projectId = this.namespaceProjects.get(namespace) ?? null
    this.db.prepare(`INSERT INTO stratagate_dsh_session_bindings(session_id, namespace, project_id, committed, owner, updated_at) VALUES (?, ?, ?, 1, NULL, ?)
      ON CONFLICT(session_id) DO UPDATE SET committed=1, owner=NULL, project_id=excluded.project_id, updated_at=excluded.updated_at
      WHERE committed=0 AND namespace=excluded.namespace AND (owner IS NULL OR owner=?)`)
      .run(sessionId, namespace, projectId, new Date().toISOString(), this.owner)
    const row = this.db.prepare('SELECT * FROM stratagate_dsh_session_bindings WHERE session_id = ?').get(sessionId) as unknown as SessionRow
    if (row.namespace !== namespace || !row.committed) throw new Error('Session is reserved or committed by another writer')
    this.boundSessions.set(sessionId, row)
  }

  async knownSessionNamespace(sessionId: string): Promise<string | undefined> {
    await this.ready(sessionId)
    return this.boundSessions.get(sessionId)?.namespace ?? this.pendingSessions.get(sessionId)?.namespace ?? (this.sessionProjects.has(sessionId) ? this.projectNamespaces.get(this.sessionProjects.get(sessionId)!) : undefined)
  }

  metadata(): Array<ProjectSnapshot & { namespace: string }> {
    return [...this.projects.values()].flatMap(project => {
      const namespace = this.projectNamespaces.get(project.projectId)
      return namespace ? [{ ...project, directories: [...project.directories], sessionIds: [...project.sessionIds], namespace }] : []
    })
  }
  projectForNamespace(namespace: string): ProjectSnapshot | undefined {
    const id = this.namespaceProjects.get(namespace)
    return id ? this.projects.get(id) : undefined
  }
  namespaceForProject(projectId: string): string | undefined { return this.projectNamespaces.get(projectId) }
  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled(this.pending.values())
    for (const [id, pending] of this.pendingSessions) {
      pending.count = 1
      this.release(id)
    }
    this.db.close()
    this.projects.clear(); this.sessionProjects.clear(); this.boundSessions.clear(); this.pendingSessions.clear(); this.checkedSessions.clear(); this.transientNamespaces.clear(); this.projectNamespaces.clear(); this.namespaceProjects.clear(); this.environmentProjects.clear(); this.directoryProjects.clear()
  }
}
