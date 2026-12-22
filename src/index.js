// @local/dsh-chat-transfer — Host half.
//
// Exports selected DSH chats with their image and file attachments into one
// gzip-compressed JSON Lines archive (*.dshchats) and imports such an archive
// on another machine.
//
// Import does not write session logs itself: every chat is written as a plain
// DSH session log (session.v4.jsonl) into a staging folder and handed to the
// installed dsh-chat-import plugin (service `chatImport`, format `dsh4`). That
// plugin owns the tested conversion, idempotent re-import and cwd remapping.
// This plugin only adds: chat selection, attachment bytes, one portable file.
//
// Archive layout (one JSON object per line, gzip):
//   {kind:'manifest', format:'dsh-chat-transfer', version:1, ..., sessions:[...]}
//   {kind:'attachment', type:'image'|'file', ref, data:<base64>}   (0..n)
//   {kind:'session', id, sha256, log:<session JSONL text>}         (1..n)
//   {kind:'end', sessions, attachments}

import { createReadStream, createWriteStream, promises as fsp } from 'node:fs'
import { createGzip, createGunzip } from 'node:zlib'
import { createInterface } from 'node:readline'
import { createHash, randomUUID } from 'node:crypto'
import { homedir, hostname, platform } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

export const name = 'chat-transfer'
export const inject = ['sessionPersistence']

const FORMAT = 'dsh-chat-transfer'
const VERSION = 1
const PREFIX = '/api/chat-transfer'
const PLUGIN_HEADER = 'x-dsh-plugin'
const PLUGIN_HEADER_VALUE = 'chat-transfer'
const EXT = '.dshchats'
const HIDDEN_ORIGINS = new Set(['subagent', 'side'])

function dataDir() {
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(base, 'chat-transfer')
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function errorText(error) {
  return String((error && error.message) || error)
}

function httpError(status, code, message) {
  const error = new Error(message)
  error.statusCode = status
  error.code = code
  return error
}

async function exists(path) {
  try {
    await fsp.stat(path)
    return true
  } catch {
    return false
  }
}

function pad(n) {
  return String(n).padStart(2, '0')
}

async function defaultExportPath() {
  const d = new Date()
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`
  const downloads = join(homedir(), 'Downloads')
  const dir = (await exists(downloads)) ? downloads : homedir()
  return join(dir, `dsh-chats-${stamp}${EXT}`)
}

/** A free path: never overwrite an existing file, add " (2)", " (3)", ... instead. */
async function freePath(path) {
  if (!(await exists(path))) return path
  const ext = path.toLowerCase().endsWith(EXT) ? EXT : ''
  const stem = ext ? path.slice(0, -ext.length) : path
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem} (${i})${ext}`
    if (!(await exists(candidate))) return candidate
  }
  throw new Error('Не удалось подобрать свободное имя файла: ' + path)
}

/** Every image/file attachment reference inside one event (deep walk, no recursion limit issues). */
function collectRefs(root, images, files) {
  const stack = [root]
  while (stack.length > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item === 'object') stack.push(item)
      continue
    }
    const att = value.attachment
    if (att && typeof att === 'object' && typeof att.attachmentId === 'string' && att.attachmentId) {
      if (value.type === 'image' && typeof att.mediaType === 'string') {
        if (!images.has(att.attachmentId)) images.set(att.attachmentId, att)
      } else if (value.type === 'file') {
        if (!files.has(att.attachmentId)) files.set(att.attachmentId, att)
      }
    }
    for (const key of Object.keys(value)) {
      const child = value[key]
      if (child && typeof child === 'object') stack.push(child)
    }
  }
}

/** Replace attachment references whose id changed after saving on this machine. */
function remapRefs(root, refMap) {
  let changed = false
  const stack = [root]
  while (stack.length > 0) {
    const value = stack.pop()
    if (!value || typeof value !== 'object') continue
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item === 'object') stack.push(item)
      continue
    }
    const att = value.attachment
    if ((value.type === 'image' || value.type === 'file') && att && typeof att === 'object' && typeof att.attachmentId === 'string') {
      const next = refMap.get(att.attachmentId)
      if (next && next.attachmentId !== att.attachmentId) {
        value.attachment = { ...next, ...(att.name && !next.name ? { name: att.name } : {}) }
        changed = true
      }
    }
    for (const key of Object.keys(value)) {
      const child = value[key]
      if (child && typeof child === 'object') stack.push(child)
    }
  }
  return changed
}

/** Same text form as dsh-chat-import's bundle log: a session header line, then one event per line. */
function sessionLogText(header, events) {
  const head = { type: 'session' }
  if (header && typeof header.id === 'string' && header.id) head.id = header.id
  if (header && typeof header.cwd === 'string' && header.cwd) head.cwd = header.cwd
  if (header && typeof header.createdAt === 'number') head.createdAt = header.createdAt
  const lines = [JSON.stringify(head)]
  for (const event of events) if (event && typeof event === 'object') lines.push(JSON.stringify(event))
  return lines.join('\n') + '\n'
}

/** Write one line honoring backpressure. */
function writeLine(stream, object) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    stream.once('error', onError)
    const ok = stream.write(JSON.stringify(object) + '\n')
    const done = () => {
      stream.off('error', onError)
      resolve()
    }
    if (ok) done()
    else stream.once('drain', done)
  })
}

function finishStream(stream) {
  return new Promise((resolve, reject) => {
    stream.once('error', reject)
    stream.once('finish', resolve)
    stream.end()
  })
}

/** Iterate archive lines as parsed objects. */
async function* readArchive(path) {
  const input = createReadStream(path).pipe(createGunzip())
  const lines = createInterface({ input, crlfDelay: Infinity })
  let index = 0
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      let object
      try {
        object = JSON.parse(line)
      } catch {
        throw new Error(`Файл повреждён: строка ${index + 1} не является JSON`)
      }
      if (index === 0 && (!object || object.kind !== 'manifest' || object.format !== FORMAT)) {
        throw new Error('Это не файл переноса чатов (.dshchats)')
      }
      index++
      yield object
    }
  } catch (error) {
    if (error && (error.code === 'Z_DATA_ERROR' || error.code === 'Z_BUF_ERROR' || /incorrect header check|unexpected end of file/i.test(String(error.message)))) {
      throw new Error('Файл повреждён или не является архивом .dshchats')
    }
    throw error
  } finally {
    lines.close()
    input.destroy()
  }
}

async function readManifest(path) {
  for await (const object of readArchive(path)) {
    if (object.version !== VERSION) throw new Error(`Неподдерживаемая версия файла: ${object.version}`)
    return object
  }
  throw new Error('Файл пустой')
}

function debugLog(...parts) {
  const line = new Date().toISOString() + ' ' + parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ') + '\n'
  fsp.mkdir(dataDir(), { recursive: true }).then(() => fsp.appendFile(join(dataDir(), 'debug.log'), line)).catch(() => {})
}

export function apply(ctx) {
  const state = { busy: null }

  async function begin(label, work) {
    if (state.busy) throw httpError(409, 'BUSY', `Уже выполняется: ${state.busy}. Дождитесь окончания.`)
    state.busy = label
    try {
      return await work()
    } finally {
      state.busy = null
    }
  }

  // ---------- session access ----------

  async function readSession(id) {
    const sp = ctx.sessionPersistence
    const handle = await sp.open(id, 'read')
    try {
      const out = await handle.read(0, Number.MAX_SAFE_INTEGER)
      return { header: handle.header, events: Array.isArray(out && out.events) ? out.events : [] }
    } finally {
      try {
        await handle.close()
      } catch (error) {
        ctx.logger?.warn?.('[chat-transfer] read handle close failed', id, errorText(error))
      }
    }
  }

  async function titlesFor(ids) {
    const map = new Map()
    const query = ctx.get('sessionQuery')
    if (!query || typeof query.readTitleSnapshots !== 'function' || ids.length === 0) return map
    try {
      const results = await query.readTitleSnapshots(ids)
      for (const r of results) {
        if (!r || r.status !== 'fulfilled' || !r.value || !r.value.title) continue
        const snap = r.value.title
        const text = typeof snap === 'string' ? snap : typeof snap.title === 'string' ? snap.title : null
        if (text) map.set(r.value.session.id, text)
      }
    } catch (error) {
      ctx.logger?.warn?.('[chat-transfer] titles failed', errorText(error))
    }
    return map
  }

  /** Session id -> { title, path } of the workspace that lists it (source machine). */
  function workspaceOfSessions() {
    const map = new Map()
    const wr = ctx.get('workspaceRegistry')
    if (!wr || typeof wr.list !== 'function') return map
    try {
      for (const ws of wr.list()) {
        for (const sid of ws.sessionIds || []) map.set(sid, { title: ws.title || null, path: ws.path || null })
      }
    } catch (error) {
      debugLog('workspace list failed', errorText(error))
    }
    return map
  }

  /** Chats offered for export: persisted, not subagent/side sessions, not empty. Newest first. */
  async function listChats() {
    const snapshots = await ctx.sessionPersistence.list()
    const rows = []
    for (const snap of snapshots || []) {
      const header = snap && snap.header
      if (!header || !header.id) continue
      if (header.origin && HIDDEN_ORIGINS.has(header.origin)) continue
      if (typeof snap.eventCount === 'number' && snap.eventCount === 0) continue
      let updatedAt = header.createdAt || 0
      const file = snap.location && typeof snap.location.path === 'string' ? snap.location.path : null
      if (file) {
        try {
          updatedAt = (await fsp.stat(file)).mtimeMs
        } catch {
          /* keep createdAt */
        }
      }
      rows.push({
        id: header.id,
        cwd: header.cwd || null,
        project: header.cwd ? basename(header.cwd) : null,
        createdAt: header.createdAt || null,
        updatedAt,
        eventCount: typeof snap.eventCount === 'number' ? snap.eventCount : null,
        sizeBytes: typeof snap.sizeBytes === 'number' ? snap.sizeBytes : null,
        origin: header.origin || null,
        title: null,
      })
    }
    const titles = await titlesFor(rows.map((r) => r.id))
    for (const row of rows) row.title = titles.get(row.id) || null
    rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    return { sessions: rows, chatImportAvailable: !!ctx.get('chatImport') }
  }

  // ---------- export ----------

  async function exportChats({ ids, path } = {}, onProgress = () => {}) {
    if (!Array.isArray(ids) || ids.length === 0) throw httpError(400, 'NO_SELECTION', 'Не выбрано ни одного чата')
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))]
    const target = await freePath(typeof path === 'string' && path.trim() ? path.trim() : await defaultExportPath())
    await fsp.mkdir(dirname(target), { recursive: true })
    const workDir = join(dataDir(), 'work', randomUUID())
    await fsp.mkdir(workDir, { recursive: true })
    const sessionsTmp = join(workDir, 'sessions.jsonl')
    const partPath = target + '.part'
    const attachments = ctx.get('attachments')
    const titles = await titlesFor(unique)
    const workspaces = workspaceOfSessions()
    const manifestSessions = []
    const images = new Map()
    const files = new Map()
    const failed = []
    const total = unique.length
    try {
      // Pass 1: read each chat once, keep its log in a temporary file, collect attachment refs.
      const tmp = createWriteStream(sessionsTmp)
      for (let i = 0; i < unique.length; i++) {
        const id = unique[i]
        onProgress({ phase: 'read', done: i, total, label: titles.get(id) || id })
        try {
          const { header, events } = await readSession(id)
          const sessionImages = new Map()
          const sessionFiles = new Map()
          for (const event of events) collectRefs(event, sessionImages, sessionFiles)
          for (const [k, v] of sessionImages) images.set(k, v)
          for (const [k, v] of sessionFiles) files.set(k, v)
          const log = sessionLogText(header, events)
          const digest = sha256(log)
          await writeLine(tmp, { kind: 'session', id, sha256: digest, log })
          manifestSessions.push({
            id,
            title: titles.get(id) || null,
            cwd: header.cwd || null,
            workspace: workspaces.get(id) || null,
            createdAt: header.createdAt || null,
            eventCount: events.length,
            turns: events.filter((e) => e && e.type === 'turn/start').length,
            attachments: [...sessionImages.keys(), ...sessionFiles.keys()],
            sha256: digest,
          })
        } catch (error) {
          failed.push({ id, title: titles.get(id) || null, error: errorText(error) })
        }
      }
      await finishStream(tmp)
      if (manifestSessions.length === 0) {
        throw httpError(500, 'NOTHING_EXPORTED', 'Не удалось прочитать ни одного чата: ' + failed.map((f) => f.error).join('; '))
      }

      // Pass 2: manifest, attachment bytes, then the session lines.
      const file = createWriteStream(partPath)
      const gzip = createGzip({ level: 6 })
      gzip.pipe(file)
      const fileDone = new Promise((resolve, reject) => {
        file.once('finish', resolve)
        file.once('error', reject)
      })
      await writeLine(gzip, {
        kind: 'manifest',
        format: FORMAT,
        version: VERSION,
        exportedAt: Date.now(),
        sourceHome: homedir(),
        sourceHost: hostname(),
        sourcePlatform: platform(),
        sessions: manifestSessions,
        attachmentCount: images.size + files.size,
      })
      const missing = []
      let written = 0
      const attachmentTotal = images.size + files.size
      let attachmentIndex = 0
      for (const [id, ref] of images) {
        onProgress({ phase: 'attachments', done: attachmentIndex++, total: attachmentTotal, label: ref.name || id })
        try {
          if (!attachments || typeof attachments.readImage !== 'function') throw new Error('служба вложений недоступна')
          const stored = await attachments.readImage(ref)
          await writeLine(gzip, { kind: 'attachment', type: 'image', ref: stored.ref || ref, data: Buffer.from(stored.data).toString('base64') })
          written++
        } catch (error) {
          missing.push({ id, type: 'image', error: errorText(error) })
        }
      }
      for (const [id, ref] of files) {
        onProgress({ phase: 'attachments', done: attachmentIndex++, total: attachmentTotal, label: ref.name || id })
        try {
          if (!attachments || typeof attachments.readFileStream !== 'function') throw new Error('служба вложений недоступна')
          const chunks = []
          for await (const chunk of attachments.readFileStream(ref)) chunks.push(Buffer.from(chunk))
          await writeLine(gzip, { kind: 'attachment', type: 'file', ref, data: Buffer.concat(chunks).toString('base64') })
          written++
        } catch (error) {
          missing.push({ id, type: 'file', error: errorText(error) })
        }
      }
      onProgress({ phase: 'write', done: 0, total: 1, label: basename(target) })
      const tmpLines = createInterface({ input: createReadStream(sessionsTmp), crlfDelay: Infinity })
      for await (const line of tmpLines) {
        if (!line) continue
        if (!gzip.write(line + '\n')) await new Promise((resolve) => gzip.once('drain', resolve))
      }
      await writeLine(gzip, { kind: 'end', sessions: manifestSessions.length, attachments: written })
      gzip.end()
      await fileDone
      await fsp.rename(partPath, target)
      const size = (await fsp.stat(target)).size
      return {
        path: target,
        sizeBytes: size,
        exported: manifestSessions.length,
        attachments: written,
        missingAttachments: missing,
        failed,
      }
    } catch (error) {
      await fsp.rm(partPath, { force: true }).catch(() => {})
      throw error
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  // ---------- inspect / import ----------

  function defaultRemap(manifest) {
    const from = typeof manifest.sourceHome === 'string' ? manifest.sourceHome : ''
    const to = homedir()
    return from && from !== to ? { from, to } : null
  }

  async function inspectArchive(path) {
    const manifest = await readManifest(path)
    const knownIds = new Set()
    try {
      for (const snap of await ctx.sessionPersistence.list()) if (snap && snap.header) knownIds.add(snap.header.id)
    } catch {
      /* best effort */
    }
    return {
      path,
      exportedAt: manifest.exportedAt || null,
      sourceHost: manifest.sourceHost || null,
      sourceHome: manifest.sourceHome || null,
      attachmentCount: manifest.attachmentCount || 0,
      remap: defaultRemap(manifest),
      sessions: (manifest.sessions || []).map((s) => ({
        id: s.id,
        title: s.title || null,
        cwd: s.cwd || null,
        project: s.workspace && s.workspace.title ? s.workspace.title : (s.cwd ? basename(s.cwd) : null),
        createdAt: s.createdAt || null,
        eventCount: s.eventCount || 0,
        turns: s.turns || 0,
        attachments: Array.isArray(s.attachments) ? s.attachments.length : 0,
        existsHere: knownIds.has(s.id),
      })),
      chatImportAvailable: !!ctx.get('chatImport'),
    }
  }

  /** Same prefix rule as dsh-chat-import's cwdRemap: whole path segments, longest prefix wins. */
  function applyRemap(cwd, remaps) {
    if (typeof cwd !== 'string' || !cwd) return cwd
    let best = null
    for (const r of remaps) {
      const from = r.from.replace(/[\\/]+$/, '')
      if (cwd === from || cwd.startsWith(from + '/') || cwd.startsWith(from + '\\')) {
        if (!best || from.length > best.from.length) best = { from, to: r.to.replace(/[\\/]+$/, '') }
      }
    }
    if (!best) return cwd
    const rest = cwd.slice(best.from.length).replace(/^[\\/]+/, '')
    return rest ? join(best.to, rest) : best.to
  }

  function isInsideHome(path) {
    const home = homedir().replace(/[\\/]+$/, '')
    return typeof path === 'string' && path.startsWith(home + '/') && path.length > home.length + 1
  }

  /**
   * Make sure the chat's project folder and its workspace exist here, so dsh-chat-import
   * files the chat under that workspace instead of its shared fallback workspace.
   * Returns { cwd, workspace, createdFolder, createdWorkspace } or { cwd, reason }.
   */
  async function prepareWorkspace(targetCwd, sourceWorkspace, { createFolders }) {
    if (!targetCwd) return { cwd: null, reason: 'у чата нет папки проекта' }
    if (targetCwd.replace(/[\\/]+$/, '') === homedir().replace(/[\\/]+$/, '')) return { cwd: targetCwd, reason: 'папка проекта — домашняя папка' }
    const wr = ctx.get('workspaceRegistry')
    if (!wr || typeof wr.create !== 'function') return { cwd: targetCwd, reason: 'реестр пространств недоступен' }
    let createdFolder = false
    if (!(await exists(targetCwd))) {
      if (!createFolders) return { cwd: targetCwd, reason: 'папки проекта нет на этом компьютере' }
      if (!isInsideHome(targetCwd)) return { cwd: targetCwd, reason: 'папка проекта вне домашней папки: ' + targetCwd }
      await fsp.mkdir(targetCwd, { recursive: true })
      createdFolder = true
    }
    let ws = null
    try {
      ws = await wr.resolveByPath(targetCwd)
    } catch {
      ws = null
    }
    let createdWorkspace = false
    if (!ws) {
      const sameFolder = sourceWorkspace && sourceWorkspace.title && sourceWorkspace.path
        && basename(sourceWorkspace.path) === basename(targetCwd)
      const title = sameFolder ? sourceWorkspace.title : basename(targetCwd)
      ws = await wr.create(targetCwd, title)
      createdWorkspace = true
    }
    return { cwd: targetCwd, workspace: ws ? { title: ws.title, path: ws.path } : null, createdFolder, createdWorkspace }
  }

  /** Earlier imports of one source chat here: import-<id>, import-<id>-2, ... with their workspace. */
  function existingImports(sourceId, snapshots) {
    const wr = ctx.get('workspaceRegistry')
    const wsOf = new Map()
    try {
      for (const ws of (wr && typeof wr.list === 'function' ? wr.list() : [])) {
        for (const sid of ws.sessionIds || []) wsOf.set(sid, ws)
      }
    } catch {
      /* best effort */
    }
    const base = 'import-' + sourceId
    const out = []
    for (const snap of snapshots) {
      const h = snap && snap.header
      if (!h || (h.id !== base && !h.id.startsWith(base + '-'))) continue
      const ws = wsOf.get(h.id) || null
      out.push({ id: h.id, cwd: h.cwd || null, workspacePath: ws ? ws.path : null })
    }
    return out
  }

  /**
   * dsh-chat-import titles every import "DSH V4 · <title>". Put the chat's own title back
   * through the same rename the sidebar uses. Best effort: a failure keeps the prefixed title.
   */
  async function restoreTitle(sessionId, title) {
    if (!sessionId || typeof title !== 'string' || !title.trim()) return false
    const query = ctx.get('sessionQuery')
    try {
      const current = query && typeof query.readTitle === 'function' ? await query.readTitle(sessionId) : null
      if (current && current.title === title) return false
    } catch {
      /* rename anyway */
    }
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.rename !== 'function') return false
    try {
      await controller.rename({ sessionId, title })
      return true
    } catch (error) {
      debugLog('rename failed', sessionId, errorText(error))
      return false
    }
  }

  async function turnCount(sessionId) {
    try {
      const { events } = await readSession(sessionId)
      return events.filter((e) => e && e.type === 'turn/start').length
    } catch {
      return null
    }
  }

  async function importArchive({ path, ids, remap, createFolders = true, moveExisting = true, keepTitles = true } = {}, onProgress = () => {}) {
    const chatImport = ctx.get('chatImport')
    if (!chatImport || typeof chatImport.importPath !== 'function') {
      throw httpError(503, 'NO_CHAT_IMPORT', 'Для импорта нужен включённый плагин dsh-chat-import (служба chatImport не найдена).')
    }
    if (typeof path !== 'string' || !path) throw httpError(400, 'NO_FILE', 'Не указан файл')
    const manifest = await readManifest(path)
    const wanted = new Set(Array.isArray(ids) && ids.length > 0 ? ids : (manifest.sessions || []).map((s) => s.id))
    const selected = (manifest.sessions || []).filter((s) => wanted.has(s.id))
    if (selected.length === 0) throw httpError(400, 'NO_SELECTION', 'Не выбрано ни одного чата')
    const needed = new Set()
    for (const s of selected) for (const a of s.attachments || []) needed.add(a)
    const titleOf = new Map(selected.map((s) => [s.id, s.title || s.id]))

    const cwdRemap = []
    if (remap && typeof remap.from === 'string' && remap.from.trim() && typeof remap.to === 'string' && remap.to.trim()) {
      cwdRemap.push({ from: remap.from.trim(), to: remap.to.trim() })
    } else if (remap !== false) {
      // Different home folder on this machine: move project paths under this home by default.
      const auto = defaultRemap(manifest)
      if (auto) cwdRemap.push(auto)
    }
    const sessionInfo = new Map(selected.map((s) => [s.id, s]))
    let snapshots = []
    try {
      snapshots = await ctx.sessionPersistence.list()
    } catch {
      snapshots = []
    }
    const createdFolders = []
    const createdWorkspaces = []

    const attachments = ctx.get('attachments')
    const refMap = new Map()
    const attachmentErrors = []
    const results = []
    const stagingRoot = join(dataDir(), 'staging')
    let attachmentDone = 0
    let sessionDone = 0

    for await (const object of readArchive(path)) {
      if (object.kind === 'attachment') {
        const id = object.ref && object.ref.attachmentId
        if (!id || !needed.has(id)) continue
        onProgress({ phase: 'attachments', done: attachmentDone++, total: needed.size, label: object.ref.name || id })
        try {
          if (!attachments) throw new Error('служба вложений недоступна')
          const data = Buffer.from(String(object.data || ''), 'base64')
          let saved
          if (object.type === 'image') {
            saved = await attachments.saveImage({ data: new Uint8Array(data), mediaType: object.ref.mediaType, ...(object.ref.name ? { name: object.ref.name } : {}) })
          } else {
            saved = await attachments.saveFile({ data: new Uint8Array(data), ...(object.ref.name ? { name: object.ref.name } : {}) })
          }
          refMap.set(id, saved)
        } catch (error) {
          attachmentErrors.push({ id, error: errorText(error) })
        }
        continue
      }
      if (object.kind !== 'session' || !wanted.has(object.id)) continue
      const id = object.id
      onProgress({ phase: 'import', done: sessionDone++, total: selected.length, label: titleOf.get(id) || id })
      try {
        if (typeof object.log !== 'string' || sha256(object.log) !== object.sha256) {
          throw new Error('контрольная сумма не совпадает — чат в файле повреждён')
        }
        let log = object.log
        if (refMap.size > 0) {
          const lines = log.split('\n')
          let changed = false
          for (let i = 1; i < lines.length; i++) {
            if (!lines[i] || !lines[i].includes('attachmentId')) continue
            const event = JSON.parse(lines[i])
            if (remapRefs(event, refMap)) {
              lines[i] = JSON.stringify(event)
              changed = true
            }
          }
          if (changed) log = lines.join('\n')
        }
        const stagingDir = join(stagingRoot, String(id).replace(/[^A-Za-z0-9._-]/g, '_'))
        await fsp.mkdir(stagingDir, { recursive: true })
        const stagingFile = join(stagingDir, 'session.v4.jsonl')
        let current = null
        try {
          current = await fsp.readFile(stagingFile, 'utf8')
        } catch {
          /* first import */
        }
        if (current !== log) await fsp.writeFile(stagingFile, log, 'utf8')
        const info = sessionInfo.get(id) || {}
        const targetCwd = applyRemap(info.cwd || null, cwdRemap)
        const place = await prepareWorkspace(targetCwd, info.workspace || null, { createFolders })
        if (place.createdFolder) createdFolders.push(place.cwd)
        if (place.createdWorkspace && place.workspace) createdWorkspaces.push(place.workspace.title)

        // Earlier imports that landed outside their project (dsh-chat-import's shared
        // workspace): import a fresh copy into the right workspace, then archive the old
        // copy when nobody continued it here. Archive is reversible; nothing is deleted.
        let mode = {}
        let toArchive = []
        let note = null
        if (moveExisting && place.workspace) {
          const earlier = existingImports(id, snapshots)
          const placedRight = earlier.some((e) => e.workspacePath && e.workspacePath === place.workspace.path)
          // Only copies in dsh-chat-import's shared workspace (or in none) count as misplaced;
          // a copy the user keeps in another workspace is left alone.
          const inFallback = (e) => !e.workspacePath || basename(e.workspacePath) === 'dsh-chat-import-workspace'
          const misplaced = earlier.filter(inFallback)
          if (!placedRight && misplaced.length > 0) {
            mode = { force: true }
            for (const e of misplaced) {
              const turns = await turnCount(e.id)
              if (turns !== null && typeof info.turns === 'number' && turns <= info.turns) toArchive.push(e.id)
            }
            note = toArchive.length === misplaced.length
              ? 'перенесён в «' + place.workspace.title + '»; старая копия убрана в архив'
              : 'новая копия в «' + place.workspace.title + '»; старая продолжалась здесь и оставлена'
          }
        }
        const out = await chatImport.importPath({
          format: 'dsh4',
          path: stagingFile,
          storeImages: true,
          ...(cwdRemap.length > 0 ? { cwdRemap } : {}),
          ...mode,
        })
        const status = out && out.status ? out.status : (out && out.alreadyImported ? 'already-imported' : 'imported')
        if (keepTitles && out && out.sessionId && (status === 'imported' || status === 'appended')) {
          await restoreTitle(out.sessionId, info.title || null)
        }
        let moved = false
        if (toArchive.length > 0 && status === 'imported' && out && out.sessionId) {
          const wr = ctx.get('workspaceRegistry')
          for (const oldId of toArchive) {
            if (oldId === out.sessionId) continue
            try {
              await wr.archiveSession(oldId)
              moved = true
            } catch (error) {
              debugLog('archive failed', oldId, errorText(error))
              note = 'новая копия в «' + place.workspace.title + '»; старую убрать в архив не удалось'
            }
          }
        }
        results.push({
          id,
          title: titleOf.get(id) || null,
          status: moved ? 'moved' : status,
          sessionId: out && out.sessionId ? out.sessionId : null,
          turns: out && typeof out.turns === 'number' ? out.turns : null,
          workspace: out && out.workspace ? out.workspace : (place.workspace ? place.workspace.path : null),
          workspaceTitle: place.workspace ? place.workspace.title : null,
          ...(place.reason ? { placement: place.reason } : {}),
          ...(note ? { note } : {}),
          ...(out && out.skipReason ? { reason: out.skipReason } : {}),
        })
      } catch (error) {
        results.push({ id, title: titleOf.get(id) || null, status: 'failed', error: errorText(error) })
      }
    }
    for (const s of selected) {
      if (!results.some((r) => r.id === s.id)) results.push({ id: s.id, title: s.title || null, status: 'failed', error: 'чат не найден в файле (файл обрезан?)' })
    }
    const count = (status) => results.filter((r) => r.status === status).length
    return {
      total: results.length,
      imported: count('imported'),
      appended: count('appended'),
      moved: count('moved'),
      skipped: results.filter((r) => !['imported', 'appended', 'moved', 'failed'].includes(r.status)).length,
      failed: count('failed'),
      attachmentsSaved: refMap.size,
      attachmentErrors,
      cwdRemap,
      createdFolders,
      createdWorkspaces,
      results,
    }
  }

  function reveal(path) {
    return new Promise((resolve, reject) => {
      const os = platform()
      const [cmd, args] = os === 'darwin' ? ['open', ['-R', path]]
        : os === 'win32' ? ['explorer.exe', ['/select,', path]]
          : ['xdg-open', [dirname(path)]]
      execFile(cmd, args, (error) => (error && os !== 'win32' ? reject(error) : resolve({ ok: true })))
    })
  }

  // ---------- HTTP ----------

  function sendJson(res, status, body) {
    if (res.headersSent) return
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  async function readJson(req, limit = 4 * 1024 * 1024) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) throw httpError(413, 'TOO_LARGE', 'Слишком большой запрос')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw httpError(400, 'BAD_JSON', 'Неверный JSON')
    }
  }

  function requestRejection(req) {
    const connection = ctx.get('connection')
    if (!connection || typeof connection.requestRejection !== 'function') return undefined
    const rejection = connection.requestRejection(req)
    if (rejection === undefined || rejection === 401 || rejection === 403) return rejection
    return 403
  }

  function guard(method, handler) {
    return async (req, res) => {
      try {
        const rejection = requestRejection(req)
        if (rejection !== undefined) throw httpError(rejection, 'FORBIDDEN', 'DSH отклонил запрос (проверка Host/Origin или входа)')
        if (req.method !== method) throw httpError(405, 'METHOD', `Разрешён только ${method}`)
        if (method !== 'GET' && req.headers[PLUGIN_HEADER] !== PLUGIN_HEADER_VALUE) throw httpError(403, 'FORBIDDEN', `Нет заголовка ${PLUGIN_HEADER}`)
        await handler(req, res)
      } catch (error) {
        ctx.logger?.warn?.('[chat-transfer]', errorText(error))
        if (res.headersSent) {
          if (!res.writableEnded) res.end(JSON.stringify({ type: 'error', message: errorText(error) }) + '\n')
          return
        }
        sendJson(res, error && error.statusCode ? error.statusCode : 500, { error: { code: (error && error.code) || 'INTERNAL', message: errorText(error) } })
      }
    }
  }

  /** NDJSON progress stream: {type:'progress',...} lines, then {type:'result', value} or {type:'error'}. */
  async function streamOperation(res, run) {
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
    const write = (object) => {
      if (!res.writableEnded) res.write(JSON.stringify(object) + '\n')
    }
    try {
      const value = await run((progress) => write({ type: 'progress', ...progress }))
      write({ type: 'result', value })
    } catch (error) {
      write({ type: 'error', message: errorText(error), code: (error && error.code) || 'INTERNAL' })
    }
    res.end()
  }

  const routes = [
    ['GET', '/list', async (req, res) => sendJson(res, 200, await listChats())],
    ['POST', '/export', async (req, res) => {
      const body = await readJson(req)
      await streamOperation(res, (progress) => begin('экспорт', () => exportChats(body, progress)))
    }],
    ['POST', '/upload', async (req, res) => {
      // Body is the raw archive bytes; streamed to disk, then the manifest is returned.
      const dir = join(dataDir(), 'uploads')
      await fsp.mkdir(dir, { recursive: true })
      const target = join(dir, `${Date.now()}-${randomUUID()}${EXT}`)
      await new Promise((resolve, reject) => {
        const out = createWriteStream(target)
        req.pipe(out)
        req.once('error', reject)
        out.once('error', reject)
        out.once('finish', resolve)
      })
      try {
        sendJson(res, 200, await inspectArchive(target))
      } catch (error) {
        await fsp.rm(target, { force: true }).catch(() => {})
        throw httpError(400, 'BAD_ARCHIVE', errorText(error))
      }
    }],
    ['POST', '/inspect', async (req, res) => {
      const body = await readJson(req)
      if (typeof body.path !== 'string' || !body.path) throw httpError(400, 'NO_FILE', 'Не указан файл')
      sendJson(res, 200, await inspectArchive(body.path))
    }],
    ['POST', '/import', async (req, res) => {
      const body = await readJson(req)
      await streamOperation(res, (progress) => begin('импорт', () => importArchive(body, progress)))
    }],
    ['POST', '/reveal', async (req, res) => {
      const body = await readJson(req)
      if (typeof body.path !== 'string' || !body.path || !(await exists(body.path))) throw httpError(404, 'NOT_FOUND', 'Файл не найден')
      sendJson(res, 200, await reveal(body.path))
    }],
  ]

  ctx.inject(['webServer'], (webCtx) => {
    for (const [method, path, handler] of routes) {
      webCtx.effect(() => webCtx.webServer.register({ kind: 'exact', path: PREFIX + path, auth: 'required', handler: guard(method, handler) }))
    }
  })

  // ---------- agent tool (same operations as the panel) ----------

  ctx.inject(['tools'], (toolsCtx) => {
    let defineTool
    try {
      // dsh-tools ships inside the DSH installation, not next to this linked package:
      // resolve it from the installation (DSH_INSTALL_DIR, else the Host entry module).
      const anchors = [
        process.env.DSH_INSTALL_DIR ? join(process.env.DSH_INSTALL_DIR, 'package.json') : null,
        process.argv[1] || null,
      ].filter(Boolean)
      let resolved = null
      for (const anchor of anchors) {
        try {
          resolved = createRequire(anchor).resolve('@deepseek-ai/dsh-tools')
          break
        } catch {
          /* try the next anchor */
        }
      }
      if (!resolved) {
        debugLog('tool skipped: @deepseek-ai/dsh-tools not resolvable')
        return
      }
      let disposed = false
      let dispose = null
      toolsCtx.effect(() => () => {
        disposed = true
        if (dispose) dispose()
      })
      import(pathToFileURL(resolved).href).then((mod) => {
        defineTool = mod.defineTool
        if (disposed || typeof defineTool !== 'function') return
        dispose = toolsCtx.tools.register(defineTool({
          name: 'chat_transfer',
          description:
            'Move DeepSeek Harness chats between machines. action=list returns exportable chats (id, title, project). ' +
            'action=export writes the chats given in ids, with their images and files, into one .dshchats file (path optional, ' +
            'default ~/Downloads). action=inspect lists the chats inside a .dshchats file. action=import imports chats from a ' +
            '.dshchats file (ids optional = all) through dsh-chat-import; remapFrom/remapTo rewrite the home folder prefix of ' +
            'project paths. Re-importing an unchanged chat is skipped.',
          parameters: {
            action: { type: 'string', required: true, enum: ['list', 'export', 'inspect', 'import'], description: 'Operation.' },
            ids: { type: 'array', items: { type: 'string' }, description: 'Session ids (export: required; import: optional subset).' },
            path: { type: 'string', description: 'export: output file; inspect/import: the .dshchats file.' },
            remapFrom: { type: 'string', description: 'import: source path prefix to replace, e.g. /Users/old.' },
            remapTo: { type: 'string', description: 'import: replacement prefix on this machine. Default when omitted: the source home folder is replaced by this home folder.' },
            createFolders: { type: 'boolean', description: 'import: create missing project folders under the home folder so each chat lands in its own workspace (default true).' },
            moveExisting: { type: 'boolean', description: 'import: move chats imported earlier into the shared fallback workspace into their project workspaces (default true).' },
          },
          output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
          },
          async execute(args) {
            if (args.action === 'list') {
              const out = await listChats()
              return { count: out.sessions.length, sessions: out.sessions.map((s) => ({ id: s.id, title: s.title, project: s.project, updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : null })) }
            }
            if (args.action === 'export') return begin('экспорт', () => exportChats({ ids: args.ids, path: args.path }))
            if (args.action === 'inspect') return inspectArchive(args.path)
            if (args.action === 'import') {
              const remap = args.remapFrom && args.remapTo ? { from: args.remapFrom, to: args.remapTo } : undefined
              return begin('импорт', () => importArchive({ path: args.path, ids: args.ids, remap, createFolders: args.createFolders !== false, moveExisting: args.moveExisting !== false }))
            }
            throw new Error('Unknown action: ' + args.action)
          },
        }))
        debugLog('tool registered')
      }).catch((error) => debugLog('tool import failed', errorText(error)))
    } catch (error) {
      debugLog('tool not registered', errorText(error))
    }
  })
}
