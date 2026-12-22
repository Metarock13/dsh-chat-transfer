// @local/dsh-chat-transfer — Client half (hand-written __ModuleLoader__ module, no build step).
// Slots: sidebar.panellist (left-panel icon) + main (the panel page, same id).
window.__ModuleLoader__.load({
  id: '@local/dsh-chat-transfer',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState, useCallback } = React

    const PANEL_ID = 'chat-transfer'
    const PREFIX = '/api/chat-transfer'
    const HEADERS = { 'x-dsh-plugin': 'chat-transfer' }

    let clientCtx = null
    const t = (ru, en) => {
      try {
        return clientCtx && clientCtx.locale ? clientCtx.locale.resolveText({ ru, en }) : ru
      } catch {
        return ru
      }
    }

    const CSS = `
      .ct-page { display:flex; flex-direction:column; flex:1 1 auto; width:100%; height:100%; min-width:0; min-height:0;
        box-sizing:border-box; overflow:auto; padding:18px clamp(12px,3%,36px) 16px;
        background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-size:14px; line-height:1.45; }
      .ct-page h1 { font-size:20px; font-weight:600; line-height:28px; margin:0 0 4px; }
      .ct-sub { color:var(--dsw-alias-label-secondary); font-size:13px; margin:0 0 14px; }
      .ct-tabs { display:flex; gap:4px; border-bottom:1px solid var(--dsw-alias-border-l1); margin-bottom:14px; }
      .ct-tab { background:none; border:0; border-bottom:2px solid transparent; padding:8px 12px; font:inherit; cursor:pointer;
        color:var(--dsw-alias-label-secondary); }
      .ct-tab[aria-selected=true] { color:var(--dsw-alias-label-primary); border-bottom-color:var(--dsw-alias-brand-primary); font-weight:600; }
      .ct-bar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:10px; }
      .ct-input { min-height:32px; box-sizing:border-box; padding:5px 10px; border-radius:8px; font:inherit; font-size:13px;
        border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); }
      .ct-btn { min-height:32px; padding:5px 14px; border-radius:8px; font:inherit; font-size:13px; cursor:pointer;
        border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary);
        transition:background .15s ease, opacity .15s ease; }
      .ct-btn:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
      .ct-btn:disabled { opacity:.5; cursor:default; }
      .ct-primary { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:#fff; font-weight:600; }
      .ct-primary:hover:not(:disabled) { background:var(--dsw-alias-brand-primary); opacity:.9; }
      .ct-page :is(input,button):focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-1px; }
      .ct-list { border:1px solid var(--dsw-alias-border-l1); border-radius:10px; overflow:auto; flex:1 1 auto; min-height:160px; }
      .ct-row { display:flex; gap:10px; align-items:center; padding:7px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); cursor:pointer; }
      .ct-row:last-child { border-bottom:0; }
      .ct-row:hover { background:color-mix(in srgb, var(--dsw-alias-label-secondary) 6%, transparent); }
      .ct-row.ct-sel { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent); }
      .ct-row input { flex:0 0 auto; margin:0; width:16px; height:16px; accent-color:var(--dsw-alias-brand-primary); }
      .ct-title { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .ct-meta { flex:0 0 auto; color:var(--dsw-alias-label-secondary); font-size:12px; white-space:nowrap; }
      .ct-tag { flex:0 0 auto; font-size:11px; padding:1px 7px; border-radius:10px; border:1px solid var(--dsw-alias-border-l2);
        color:var(--dsw-alias-label-secondary); white-space:nowrap; }
      .ct-progress { height:6px; border-radius:3px; background:var(--dsw-alias-bg-layer-2); overflow:hidden; margin:8px 0 4px; }
      .ct-progress > div { height:100%; background:var(--dsw-alias-brand-primary); transition:width .2s ease; }
      .ct-progress.ct-indet > div { width:30% !important; animation:ctSlide 1.1s ease-in-out infinite; }
      @keyframes ctSlide { from { transform:translateX(-100%) } to { transform:translateX(340%) } }
      .ct-card { border:1px solid var(--dsw-alias-border-l2); border-radius:10px; padding:12px 14px; margin:10px 0; background:var(--dsw-alias-bg-layer-1); }
      .ct-ok { color:var(--dsw-alias-state-success-primary); }
      .ct-err { color:var(--dsw-alias-state-error-primary); }
      .ct-warn { color:var(--dsw-alias-state-warn-primary); }
      .ct-muted { color:var(--dsw-alias-label-secondary); font-size:13px; }
      .ct-mono { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; word-break:break-all; }
      .ct-grid { display:grid; grid-template-columns:auto 1fr; gap:6px 10px; align-items:center; }
    `

    async function api(path, body) {
      const init = body === undefined ? {} : {
        method: 'POST',
        headers: { ...HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }
      const res = await fetch(PREFIX + path, { credentials: 'same-origin', ...init })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error((data && data.error && data.error.message) || `HTTP ${res.status}`)
      return data
    }

    /** POST that answers NDJSON progress lines; resolves with the final value. */
    async function streamApi(path, body, onProgress) {
      const res = await fetch(PREFIX + path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { ...HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}))
        throw new Error((data && data.error && data.error.message) || `HTTP ${res.status}`)
      }
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let result
      for (;;) {
        const { value, done } = await reader.read()
        if (value) buffer += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim()
          buffer = buffer.slice(nl + 1)
          if (!line) continue
          const msg = JSON.parse(line)
          if (msg.type === 'progress') onProgress(msg)
          else if (msg.type === 'result') result = msg.value
          else if (msg.type === 'error') throw new Error(msg.message)
        }
        if (done) break
      }
      if (result === undefined) throw new Error(t('Сервер не вернул результат', 'The server returned no result'))
      return result
    }

    function fmtDate(ms) {
      if (!ms) return ''
      try {
        return new Date(ms).toLocaleString(undefined, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      } catch {
        return ''
      }
    }

    function fmtSize(bytes) {
      if (typeof bytes !== 'number') return ''
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    }

    const PHASES = {
      read: () => t('Чтение чатов', 'Reading chats'),
      attachments: () => t('Вложения', 'Attachments'),
      write: () => t('Запись файла', 'Writing file'),
      import: () => t('Импорт чатов', 'Importing chats'),
    }

    function Progress({ progress }) {
      if (!progress) return null
      const known = progress.total > 0
      const pct = known ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0
      return h('div', { role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'ct-progress' + (known ? '' : ' ct-indet') }, h('div', { style: { width: pct + '%' } })),
        h('div', { className: 'ct-muted' },
          (PHASES[progress.phase] ? PHASES[progress.phase]() : '') +
          (known ? ` ${progress.done + 1}/${progress.total}` : '') +
          (progress.label ? ` — ${progress.label}` : '')))
    }

    /** Selectable chat list shared by both tabs. */
    function ChatList({ rows, selected, setSelected, extra }) {
      if (rows.length === 0) return h('div', { className: 'ct-list' }, h('div', { className: 'ct-row ct-muted', style: { cursor: 'default' } }, t('Ничего не найдено', 'Nothing found')))
      return h('div', { className: 'ct-list', role: 'list' }, rows.map((row) => {
        const on = selected.has(row.id)
        const toggle = () => {
          const next = new Set(selected)
          if (on) next.delete(row.id)
          else next.add(row.id)
          setSelected(next)
        }
        return h('label', { key: row.id, role: 'listitem', className: 'ct-row' + (on ? ' ct-sel' : '') },
          h('input', { type: 'checkbox', checked: on, onChange: toggle }),
          h('span', { className: 'ct-title', title: row.title || row.id }, row.title || t('Без названия', 'Untitled')),
          row.project ? h('span', { className: 'ct-tag', title: row.cwd || '' }, row.project) : null,
          extra ? extra(row) : null)
      }))
    }

    function useFilter(rows, query) {
      return useMemo(() => {
        const q = query.trim().toLowerCase()
        if (!q) return rows
        return rows.filter((r) => [r.title, r.project, r.cwd, r.id].some((v) => v && String(v).toLowerCase().includes(q)))
      }, [rows, query])
    }

    function SelectAll({ visible, selected, setSelected }) {
      const all = visible.length > 0 && visible.every((r) => selected.has(r.id))
      return h('label', { className: 'ct-muted', style: { display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' } },
        h('input', {
          type: 'checkbox', checked: all,
          onChange: () => {
            const next = new Set(selected)
            for (const r of visible) all ? next.delete(r.id) : next.add(r.id)
            setSelected(next)
          },
        }),
        t('Выбрать все', 'Select all'))
    }

    // ---------- Export tab ----------

    function ExportTab() {
      const [rows, setRows] = useState(null)
      const [loadError, setLoadError] = useState(null)
      const [query, setQuery] = useState('')
      const [selected, setSelected] = useState(() => new Set())
      const [path, setPath] = useState('')
      const [progress, setProgress] = useState(null)
      const [busy, setBusy] = useState(false)
      const [result, setResult] = useState(null)
      const [error, setError] = useState(null)

      const load = useCallback(() => {
        setLoadError(null)
        api('/list').then((data) => setRows(data.sessions || [])).catch((e) => setLoadError(String(e.message || e)))
      }, [])
      useEffect(load, [load])
      const visible = useFilter(rows || [], query)

      const run = async () => {
        setBusy(true)
        setError(null)
        setResult(null)
        setProgress({ phase: 'read', done: 0, total: selected.size })
        try {
          const value = await streamApi('/export', { ids: [...selected], path: path.trim() || undefined }, setProgress)
          setResult(value)
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
          setProgress(null)
        }
      }

      return h(React.Fragment, null,
        h('p', { className: 'ct-sub' }, t(
          'Отметьте чаты. Они вместе с картинками и файлами сохранятся в один файл .dshchats — его можно перенести на другой компьютер.',
          'Tick chats. They are saved with their images and files into one .dshchats file you can move to another computer.')),
        h('div', { className: 'ct-bar' },
          h('input', { className: 'ct-input', type: 'search', placeholder: t('Поиск по названию или проекту', 'Search by title or project'), 'aria-label': t('Поиск', 'Search'), value: query, onChange: (e) => setQuery(e.target.value), style: { flex: '1 1 220px' } }),
          h(SelectAll, { visible, selected, setSelected }),
          h('button', { className: 'ct-btn', onClick: load, disabled: busy, title: t('Обновить список', 'Reload list') }, '↻')),
        loadError ? h('div', { className: 'ct-card ct-err' }, loadError) : null,
        rows === null && !loadError ? h(Progress, { progress: { phase: 'read', done: 0, total: 0, label: t('загрузка списка', 'loading list') } }) : null,
        rows !== null ? h(ChatList, {
          rows: visible, selected, setSelected,
          extra: (row) => h('span', { className: 'ct-meta' }, fmtDate(row.updatedAt)),
        }) : null,
        h('div', { className: 'ct-bar', style: { marginTop: 10 } },
          h('input', { className: 'ct-input ct-mono', placeholder: t('Куда сохранить (по умолчанию ~/Downloads)', 'Save to (default ~/Downloads)'), 'aria-label': t('Путь к файлу', 'File path'), value: path, onChange: (e) => setPath(e.target.value), style: { flex: '1 1 260px' } }),
          h('button', { className: 'ct-btn ct-primary', disabled: busy || selected.size === 0, onClick: run },
            busy ? t('Экспорт…', 'Exporting…') : t(`Экспортировать (${selected.size})`, `Export (${selected.size})`))),
        h(Progress, { progress }),
        error ? h('div', { className: 'ct-card ct-err' }, error) : null,
        result ? h('div', { className: 'ct-card' },
          h('div', { className: 'ct-ok', style: { fontWeight: 600 } }, t(
            `Готово: ${result.exported} чат(ов), ${result.attachments} вложений, ${fmtSize(result.sizeBytes)}`,
            `Done: ${result.exported} chat(s), ${result.attachments} attachments, ${fmtSize(result.sizeBytes)}`)),
          h('div', { className: 'ct-mono', style: { margin: '6px 0' } }, result.path),
          h('button', { className: 'ct-btn', onClick: () => api('/reveal', { path: result.path }).catch((e) => setError(String(e.message || e))) }, t('Показать в Finder', 'Show in folder')),
          result.failed && result.failed.length > 0 ? h('div', { className: 'ct-err', style: { marginTop: 8 } },
            t('Не удалось прочитать: ', 'Could not read: ') + result.failed.map((f) => `${f.title || f.id} (${f.error})`).join('; ')) : null,
          result.missingAttachments && result.missingAttachments.length > 0 ? h('div', { className: 'ct-warn', style: { marginTop: 8 } },
            t(`Не найдено вложений: ${result.missingAttachments.length} — в перенесённых чатах на их месте будет пусто.`,
              `Missing attachments: ${result.missingAttachments.length} — they will be blank in moved chats.`)) : null,
          h('div', { className: 'ct-muted', style: { marginTop: 8 } }, t(
            'Скопируйте файл на другой компьютер и откройте там «Перенос чатов» → «Импорт».',
            'Copy the file to the other computer and open Chat transfer → Import there.'))) : null)
    }

    // ---------- Import tab ----------

    const STATUS = {
      imported: () => t('импортирован', 'imported'),
      appended: () => t('дополнен', 'appended'),
      moved: () => t('перенесён', 'moved'),
      'already-imported': () => t('уже был импортирован', 'already imported'),
      skipped: () => t('пропущен', 'skipped'),
      failed: () => t('ошибка', 'failed'),
    }

    function ImportTab() {
      const fileInput = useRef(null)
      const [archive, setArchive] = useState(null)
      const [uploading, setUploading] = useState(false)
      const [query, setQuery] = useState('')
      const [selected, setSelected] = useState(() => new Set())
      const [remapOn, setRemapOn] = useState(false)
      const [remapFrom, setRemapFrom] = useState('')
      const [remapTo, setRemapTo] = useState('')
      const [createFolders, setCreateFolders] = useState(true)
      const [moveExisting, setMoveExisting] = useState(true)
      const [progress, setProgress] = useState(null)
      const [busy, setBusy] = useState(false)
      const [result, setResult] = useState(null)
      const [error, setError] = useState(null)
      const visible = useFilter((archive && archive.sessions) || [], query)

      const pick = async (file) => {
        if (!file) return
        setError(null)
        setResult(null)
        setArchive(null)
        setUploading(true)
        try {
          const res = await fetch(PREFIX + '/upload', { method: 'POST', credentials: 'same-origin', headers: { ...HEADERS, 'content-type': 'application/octet-stream' }, body: file })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error((data && data.error && data.error.message) || `HTTP ${res.status}`)
          setArchive(data)
          setSelected(new Set((data.sessions || []).map((s) => s.id)))
          setRemapOn(!!data.remap)
          setRemapFrom(data.remap ? data.remap.from : (data.sourceHome || ''))
          setRemapTo(data.remap ? data.remap.to : '')
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setUploading(false)
          if (fileInput.current) fileInput.current.value = ''
        }
      }

      const run = async () => {
        setBusy(true)
        setError(null)
        setResult(null)
        setProgress({ phase: 'import', done: 0, total: selected.size })
        try {
          const value = await streamApi('/import', {
            path: archive.path,
            ids: [...selected],
            remap: remapOn && remapFrom.trim() && remapTo.trim() ? { from: remapFrom.trim(), to: remapTo.trim() } : false,
            createFolders,
            moveExisting,
          }, setProgress)
          setResult(value)
        } catch (e) {
          setError(String(e.message || e))
        } finally {
          setBusy(false)
          setProgress(null)
        }
      }

      return h(React.Fragment, null,
        h('p', { className: 'ct-sub' }, t(
          'Выберите файл .dshchats, созданный на другом компьютере, и отметьте чаты для импорта.',
          'Choose a .dshchats file made on another computer and tick the chats to import.')),
        h('div', { className: 'ct-bar' },
          h('input', { ref: fileInput, type: 'file', accept: '.dshchats', style: { display: 'none' }, onChange: (e) => pick(e.target.files && e.target.files[0]) }),
          h('button', { className: 'ct-btn ct-primary', disabled: uploading || busy, onClick: () => fileInput.current && fileInput.current.click() },
            uploading ? t('Загрузка файла…', 'Loading file…') : t('Выбрать файл…', 'Choose file…'))),
        uploading ? h(Progress, { progress: { phase: 'read', done: 0, total: 0, label: t('чтение файла', 'reading file') } }) : null,
        archive && !archive.chatImportAvailable ? h('div', { className: 'ct-card ct-err' }, t(
          'Не найден плагин dsh-chat-import. Установите и включите его — импорт выполняется через него.',
          'dsh-chat-import is not available. Install and enable it — import runs through it.')) : null,
        archive ? h(React.Fragment, null,
          h('div', { className: 'ct-muted', style: { marginBottom: 8 } }, t(
            `В файле ${archive.sessions.length} чат(ов) с компьютера ${archive.sourceHost || '?'}, экспорт ${fmtDate(archive.exportedAt)}.`,
            `${archive.sessions.length} chat(s) from ${archive.sourceHost || '?'}, exported ${fmtDate(archive.exportedAt)}.`)),
          h('div', { className: 'ct-bar' },
            h('input', { className: 'ct-input', type: 'search', placeholder: t('Поиск', 'Search'), 'aria-label': t('Поиск', 'Search'), value: query, onChange: (e) => setQuery(e.target.value), style: { flex: '1 1 220px' } }),
            h(SelectAll, { visible, selected, setSelected })),
          h(ChatList, {
            rows: visible, selected, setSelected,
            extra: (row) => h(React.Fragment, null,
              row.existsHere ? h('span', { className: 'ct-tag', title: t('Этот же чат уже есть в DSH на этом компьютере', 'This chat already exists here') }, t('уже есть здесь', 'exists here')) : null,
              h('span', { className: 'ct-meta' }, fmtDate(row.createdAt))),
          }),
          h('div', { className: 'ct-card' },
            h('label', { style: { display: 'flex', gap: 8, alignItems: 'center', cursor: 'pointer', marginBottom: remapOn ? 8 : 0 } },
              h('input', { type: 'checkbox', checked: remapOn, onChange: (e) => setRemapOn(e.target.checked) }),
              t('Заменить путь к папкам проектов', 'Remap project folder paths')),
            remapOn ? h('div', { className: 'ct-grid' },
              h('span', { className: 'ct-muted' }, t('Было', 'From')),
              h('input', { className: 'ct-input ct-mono', value: remapFrom, onChange: (e) => setRemapFrom(e.target.value), placeholder: '/Users/old' }),
              h('span', { className: 'ct-muted' }, t('Стало', 'To')),
              h('input', { className: 'ct-input ct-mono', value: remapTo, onChange: (e) => setRemapTo(e.target.value), placeholder: '/Users/new' })) : null,
            h('label', { style: { display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer', marginTop: 10 } },
              h('input', { type: 'checkbox', checked: createFolders, onChange: (e) => setCreateFolders(e.target.checked), style: { marginTop: 3 } }),
              h('span', null, t('Раскладывать по пространствам проектов',
                'Put chats into their project workspaces'),
                h('div', { className: 'ct-muted' }, t('Если папки проекта нет на этом компьютере, создать пустую папку и пространство с тем же названием. Иначе такие чаты попадут в общее пространство dsh-chat-import-workspace.',
                  'Missing project folders are created empty, with a workspace of the same name. Otherwise such chats go to the shared dsh-chat-import-workspace.')))),
            h('label', { style: { display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer', marginTop: 8 } },
              h('input', { type: 'checkbox', checked: moveExisting, onChange: (e) => setMoveExisting(e.target.checked), style: { marginTop: 3 } }),
              h('span', null, t('Переложить уже импортированные чаты из общего пространства',
                'Move chats imported earlier out of the shared workspace'),
                h('div', { className: 'ct-muted' }, t('Чат появится в своём пространстве, а старая копия уйдёт в архив (её можно вернуть). Если старую копию вы уже продолжали здесь, она останется на месте.',
                  'The chat appears in its workspace and the old copy is archived (restorable). An old copy you continued here stays where it is.'))))),
          h('div', { className: 'ct-bar' },
            h('button', { className: 'ct-btn ct-primary', disabled: busy || selected.size === 0 || !archive.chatImportAvailable, onClick: run },
              busy ? t('Импорт…', 'Importing…') : t(`Импортировать (${selected.size})`, `Import (${selected.size})`)))) : null,
        h(Progress, { progress }),
        error ? h('div', { className: 'ct-card ct-err' }, error) : null,
        result ? h('div', { className: 'ct-card' },
          h('div', { className: result.failed ? 'ct-warn' : 'ct-ok', style: { fontWeight: 600, marginBottom: 6 } }, t(
            `Импортировано: ${result.imported}, перенесено: ${result.moved || 0}, дополнено: ${result.appended}, пропущено: ${result.skipped}, ошибок: ${result.failed}`,
            `Imported: ${result.imported}, moved: ${result.moved || 0}, appended: ${result.appended}, skipped: ${result.skipped}, failed: ${result.failed}`)),
          result.createdWorkspaces && result.createdWorkspaces.length > 0 ? h('div', { className: 'ct-muted', style: { marginBottom: 6 } },
            t('Созданы пространства: ', 'Workspaces created: ') + result.createdWorkspaces.join(', ')) : null,
          result.results.map((r) => h('div', { key: r.id, style: { display: 'flex', gap: 8, fontSize: 13 } },
            h('span', { className: r.status === 'failed' ? 'ct-err' : r.status === 'imported' || r.status === 'appended' || r.status === 'moved' ? 'ct-ok' : 'ct-muted', style: { flex: '0 0 auto' } },
              (STATUS[r.status] ? STATUS[r.status]() : r.status)),
            h('span', { className: 'ct-title' }, r.title || r.id),
            r.workspaceTitle ? h('span', { className: 'ct-tag' }, r.workspaceTitle) : null,
            r.error || r.note || r.placement || r.reason ? h('span', { className: 'ct-muted' }, r.error || r.note || r.placement || r.reason) : null)),
          result.attachmentErrors && result.attachmentErrors.length > 0 ? h('div', { className: 'ct-warn', style: { marginTop: 8 } },
            t(`Не удалось сохранить вложений: ${result.attachmentErrors.length}`, `Attachments not saved: ${result.attachmentErrors.length}`)) : null,
          h('div', { className: 'ct-muted', style: { marginTop: 8 } }, t(
            'Импортированные чаты появятся в списке чатов слева.',
            'Imported chats appear in the chat list on the left.'))) : null)
    }

    // ---------- Panel ----------

    function Panel() {
      const [tab, setTab] = useState('export')
      const tabBtn = (id, label) => h('button', { role: 'tab', className: 'ct-tab', 'aria-selected': tab === id, onClick: () => setTab(id) }, label)
      return h('section', { className: 'ct-page', 'aria-label': t('Перенос чатов', 'Chat transfer') },
        h('h1', null, t('Перенос чатов', 'Chat transfer')),
        h('div', { className: 'ct-tabs', role: 'tablist' }, tabBtn('export', t('Экспорт', 'Export')), tabBtn('import', t('Импорт', 'Import'))),
        tab === 'export' ? h(ExportTab, { key: 'e' }) : h(ImportTab, { key: 'i' }))
    }

    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      componentDidCatch(error) {
        console.error('[chat-transfer]', error)
      }
      render() {
        if (this.state.error) {
          return h('div', { className: 'ct-page' },
            h('div', { className: 'ct-err' }, t('Ошибка панели: ', 'Panel error: ') + String(this.state.error.message || this.state.error)),
            h('button', { className: 'ct-btn', style: { marginTop: 8, alignSelf: 'flex-start' }, onClick: () => this.setState({ error: null }) }, t('Повторить', 'Retry')))
        }
        return this.props.children
      }
    }

    function PanelEntry() {
      return h(Boundary, null, h(Panel))
    }

    function Icon({ size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M4 5h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H8l-4 3v-3.2A2 2 0 0 1 4 12V5Z' }),
        h('path', { d: 'M19 10.5a2 2 0 0 1 1 1.7V17a2 2 0 0 1-1 1.7V21l-3-2.2h-3' }),
        h('path', { d: 'M7.5 9.5h5m-2-2 2 2-2 2' }))
    }

    function apply(ctx) {
      clientCtx = ctx
      ctx.effect(() => {
        const el = document.createElement('style')
        el.id = 'dsh-chat-transfer-styles'
        el.textContent = CSS
        document.head.appendChild(el)
        return () => el.remove()
      })
      ctx.effect(() => ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID }, PanelEntry)))
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 12, label: () => t('Перенос чатов', 'Chat transfer') }, Icon)))
    }

    return { apply, inject: ['slots', 'locale'] }
  },
})
