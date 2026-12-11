import { db, stamp } from './db.js'
import { makeBook } from './lib/foliate/view.js'
import { computeStats, renderStats, buildWorkbook } from './stats.js'

const $ = s => document.querySelector(s)
const toast = (msg, ms = 2600) => {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show')
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms)
}

// ---------- Offline support ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js')
navigator.storage?.persist?.()

// ---------- Theme ----------
const applyTheme = t => document.documentElement.dataset.theme = t
applyTheme(localStorage.getItem('theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
$('#theme-toggle').onclick = () => {
    const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
    localStorage.setItem('theme', t); applyTheme(t)
    reader.view?.renderer.setStyles?.(readerCSS())
}

// ---------- Tabs ----------
let tab = 'library'
function showTab(name) {
    tab = name
    document.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === name))
    $('#library-view').hidden = name !== 'library'
    $('#stats-view').hidden = name !== 'stats'
    $('#add-btn').hidden = name !== 'library'
    if (name === 'stats') refreshStats()
}
document.querySelectorAll('.tab').forEach(b => b.onclick = () => showTab(b.dataset.tab))
const refresh = () => tab === 'stats' ? refreshStats() : renderLibrary()

// ---------- Book ids (same file on two devices → same id) ----------
async function fileId(file) {
    const buf = await file.slice(0, 1 << 20).arrayBuffer()
    const hash = await crypto.subtle.digest('SHA-256', buf)
    return [...new Uint8Array(hash)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('') + '-' + file.size
}
const asText = x => typeof x === 'string' ? x
    : Array.isArray(x) ? x.map(asText).join(', ')
    : x?.name ? asText(x.name) : x && typeof x === 'object' ? Object.values(x)[0] ?? '' : ''
const clean = s => String(s).replace(/[\u0000-\u001f�]/g, '').trim()

// ---------- Importing ----------
async function addFiles(files) {
    let added = 0
    for (const file of files) {
        try {
            const id = await fileId(file)
            const existing = await db.get('books', id)
            if (existing && !existing.deleted && await db.get('files', id)) { toast(`Already in library: ${existing.title}`); continue }
            const book = await makeBook(file)
            const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
            await db.put('files', file, id)
            try { const cover = await book.getCover?.(); if (cover) await db.put('covers', cover, id) } catch {}
            await db.put('books', stamp({
                ...(existing ?? {}),
                id, title: clean(asText(book.metadata?.title)) || file.name.replace(/\.[^.]+$/, ''),
                author: clean(asText(book.metadata?.author)), fileName: file.name,
                format: isPdf ? 'pdf' : (file.name.split('.').pop() || 'epub').toLowerCase(),
                size: file.size, addedAt: existing?.addedAt ?? Date.now(),
                location: existing?.location ?? null, progress: existing?.progress ?? 0,
                lastOpenedAt: existing?.lastOpenedAt ?? null, deleted: false,
            }))
            added++
        } catch (e) { console.error(e); toast(`Couldn't open ${file.name}`) }
    }
    if (added) { toast(`Added ${added} book${added > 1 ? 's' : ''}`); renderLibrary() }
}
$('#file-input').onchange = e => { addFiles([...e.target.files]); e.target.value = '' }
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging') })
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging') })
addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('dragging'); addFiles([...e.dataTransfer.files]) })

// ---------- Library ----------
const coverURLs = new Map()
async function renderLibrary() {
    const books = (await db.getAll('books')).filter(b => !b.deleted)
        .sort((a, b) => (b.lastOpenedAt ?? b.addedAt) - (a.lastOpenedAt ?? a.addedAt))
    $('#empty').hidden = books.length > 0
    const grid = $('#grid'); grid.replaceChildren()
    for (const b of books) {
        const hasFile = !!(await db.get('files', b.id))
        const li = document.createElement('li'); li.className = 'card'
        let url = coverURLs.get(b.id)
        if (!url) {
            const blob = await db.get('covers', b.id)
            url = blob ? URL.createObjectURL(blob) : null
            if (url) coverURLs.set(b.id, url)
        }
        const pct = Math.round(b.progress * 100)
        li.innerHTML = `
          <button class="cover" aria-label="Open">
            ${url ? `<img src="${url}" alt="">` : `<div class="placeholder"><span></span></div>`}
            <span class="fmt">${b.format}</span>
            ${b.finishedAt ? '<span class="badge-done">Finished</span>' : ''}
          </button>
          <div class="meta">
            <div class="title"></div><div class="author"></div>
            <div class="bar-bg"><div class="bar-fg" style="width:${pct}%"></div></div>
            <div class="row"><span>${pct}%</span>
              <button class="remove">Remove</button></div>
          </div>`
        li.querySelector('.title').textContent = b.title
        li.querySelector('.author').textContent = b.author
        const ph = li.querySelector('.placeholder span'); if (ph) ph.textContent = b.title
        li.querySelector('.cover').onclick = () => reader.open(b.id)
        li.querySelector('.remove').onclick = async () => {
            if (!confirm(`Remove “${b.title}”? Your reading stats for it are kept.`)) return
            await db.delete('files', b.id); await db.delete('covers', b.id)
            await db.put('books', stamp({ ...b, deleted: true }))
            renderLibrary()
        }
        grid.append(li)
    }
    const est = await navigator.storage?.estimate?.()
    if (est) $('#storage-info').textContent = `${(est.usage / 1e6).toFixed(1)} MB used on this device`
}

// ---------- Stats ----------
async function refreshStats() { renderStats($('#stats-view'), await computeStats()) }
const download = (blob, name) => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
$('#export-xlsx').onclick = async () => {
    try { download(await buildWorkbook(), `shelf-stats-${new Date().toLocaleDateString('en-CA')}.xlsx`) }
    catch (e) { console.error(e); toast('Export failed') }
}

// ---------- Reader ----------
const readerCSS = () => {
    const dark = document.documentElement.dataset.theme === 'dark'
    return `html { color-scheme: ${dark ? 'dark' : 'light'}; }
      body { color: ${dark ? '#e8e4da' : '#1d1b17'} !important; background: none !important; }
      p, li, blockquote { line-height: 1.55; hyphens: auto; }
      a { color: ${dark ? '#d9b26f' : '#8a5a12'}; }`
}
const IDLE_CAP = 5 * 60_000 // a gap longer than this between page turns isn't counted as reading

const reader = {
    view: null, book: null, session: null, saveTimer: null,
    async open(id) {
        const meta = await db.get('books', id)
        const file = await db.get('files', id)
        if (!file) return toast('Book file is missing on this device')
        this.book = { ...meta, startedAt: meta.startedAt ?? Date.now() }
        $('#reader-title').textContent = meta.title
        $('#main').hidden = true; $('#reader').hidden = false
        history.pushState({ reader: id }, '')

        const view = document.createElement('foliate-view')
        $('#view-wrap').prepend(view)
        this.view = view
        await view.open(file)
        view.renderer.setStyles?.(readerCSS())
        view.renderer.setAttribute?.('margin', '32px')
        view.renderer.setAttribute?.('max-column-count', '2')
        this.session = null
        view.addEventListener('relocate', e => this.onRelocate(e.detail))
        await view.init({ lastLocation: meta.location ?? undefined, showTextStart: meta.location == null })
        this.book.lastOpenedAt = Date.now()
        await db.put('books', stamp(this.book))
    },
    pageInfo(loc) {
        // PDF: real pages. EPUB: foliate "locations" (~1 screen of text each) — a stable page number
        const src = this.book.format === 'pdf' ? loc.section : loc.location
        return src ? { page: (src.current ?? 0) + 1, total: src.total ?? null } : { page: null, total: null }
    },
    onRelocate(loc) {
        const ok = n => Number.isFinite(n) ? n : null
        const progress = ok(loc.fraction) ?? this.book.progress ?? 0
        let { page, total } = this.pageInfo(loc)
        page = ok(page); total = ok(total)
        $('#progress').value = progress
        $('#progress-label').textContent = `${Math.round(progress * 100)}%`
        $('#page-label').textContent = page && total ? `${page} / ${total}` : ''

        const now = Date.now()
        if (!this.session) { // first relocate = where we start
            this.session = { id: crypto.randomUUID(), type: 'session', bookId: this.book.id,
                start: now, end: now, activeMs: 0, pagesRead: 0,
                fromPage: page, toPage: page, fromProgress: progress, toProgress: progress, lastActive: now, maxPage: page ?? 0 }
        } else {
            const s = this.session
            s.activeMs += Math.min(now - s.lastActive, IDLE_CAP); s.lastActive = now; s.end = now
            // Count new pages only when moving forward a small step (ignore jumps via slider/TOC)
            if (page && s.toPage && page > s.toPage && page - s.toPage <= 3) s.pagesRead += page - s.toPage
            if (s.fromPage == null) s.fromPage = page
            s.toPage = page; s.toProgress = progress
        }

        const location = this.book.format === 'pdf' ? (loc.section?.current ?? null) : (loc.cfi ?? null)
        Object.assign(this.book, { location, progress, page, totalPages: total ?? this.book.totalPages })
        if (!this.book.finishedAt && (progress >= 0.99 || (total && page >= total))) {
            this.book.finishedAt = now; toast(`🎉 Finished “${this.book.title}”`)
        }
        clearTimeout(this.saveTimer)
        this.saveTimer = setTimeout(() => this.save(), 500)
    },
    async save() { // runs often so nothing is lost if Android kills the app
        if (!this.book) return
        await db.put('books', stamp(this.book))
        const s = this.session
        if (s && s.activeMs >= 10_000) {
            const { lastActive, maxPage, ...rec } = s
            await db.put('events', stamp(rec))
        }
    },
    async close() {
        if (!this.view) return
        clearTimeout(this.saveTimer)
        if (this.session) {
            const now = Date.now()
            this.session.activeMs += Math.min(now - this.session.lastActive, IDLE_CAP)
            this.session.lastActive = now; this.session.end = now
        }
        await this.save()
        this.view.close?.(); this.view.remove(); this.view = null; this.book = null; this.session = null
        $('#reader').hidden = true; $('#main').hidden = false
        refresh()
    },
}
$('#prev').onclick = () => reader.view?.goLeft()
$('#next').onclick = () => reader.view?.goRight()
$('#back').onclick = () => history.back()
addEventListener('popstate', () => reader.close())
$('#progress').oninput = e => reader.view?.goToFraction(parseFloat(e.target.value))
addEventListener('keydown', e => {
    if (!reader.view) return
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') reader.view.goLeft()
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') { e.preventDefault(); reader.view.goRight() }
    if (e.key === 'Escape') history.back()
})
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') reader.save()
})

renderLibrary()
window.__shelfReady = true
