import { db, stamp } from './db.js'
import './lib/foliate/view.js'
import { makeBook } from './lib/foliate/view.js'

const $ = s => document.querySelector(s)
const toast = msg => {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show')
    clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2500)
}

// ---------- Offline support ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js')
navigator.storage?.persist?.() // ask the browser not to evict our books
const updateOnline = () => $('#offline-badge').hidden = navigator.onLine
addEventListener('online', updateOnline); addEventListener('offline', updateOnline); updateOnline()

// ---------- Theme ----------
const applyTheme = t => document.documentElement.dataset.theme = t
applyTheme(localStorage.getItem('theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
$('#theme-toggle').onclick = () => {
    const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
    localStorage.setItem('theme', t); applyTheme(t)
    reader.view?.renderer.setStyles?.(readerCSS())
}

// ---------- Hashing (same book on two devices → same id, for future sync) ----------
async function fileId(file) {
    const buf = await file.slice(0, 1 << 20).arrayBuffer() // first 1 MB + size is plenty
    const hash = await crypto.subtle.digest('SHA-256', buf)
    return [...new Uint8Array(hash)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('') + '-' + file.size
}

const asText = x => typeof x === 'string' ? x
    : Array.isArray(x) ? x.map(asText).join(', ')
    : x?.name ? asText(x.name) : x && typeof x === 'object' ? Object.values(x)[0] ?? '' : ''

// ---------- Importing ----------
async function addFiles(files) {
    let added = 0
    for (const file of files) {
        try {
            const id = await fileId(file)
            const existing = await db.get('books', id)
            if (existing && !existing.deleted) { toast(`Already in library: ${existing.title}`); continue }
            const book = await makeBook(file)
            const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name)
            const clean = s => s.replace(/[\u0000-\u001f�]/g, '').trim()
            const title = clean(asText(book.metadata?.title)) || file.name.replace(/\.[^.]+$/, '')
            await db.put('files', file, id)
            try { const cover = await book.getCover?.(); if (cover) await db.put('covers', cover, id) } catch {}
            await db.put('books', stamp({
                id, title, author: asText(book.metadata?.author),
                format: isPdf ? 'pdf' : (file.name.split('.').pop() || 'epub').toLowerCase(),
                size: file.size, addedAt: Date.now(),
                location: null, progress: 0, lastOpenedAt: null, deleted: false,
            }))
            added++
        } catch (e) {
            console.error(e); toast(`Couldn't open ${file.name}`)
        }
    }
    if (added) toast(`Added ${added} book${added > 1 ? 's' : ''}`)
    renderLibrary()
}

$('#file-input').onchange = e => { addFiles([...e.target.files]); e.target.value = '' }
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragging') })
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('dragging') })
addEventListener('drop', e => {
    e.preventDefault(); document.body.classList.remove('dragging')
    addFiles([...e.dataTransfer.files])
})

// ---------- Library ----------
const coverURLs = new Map()
async function renderLibrary() {
    const books = (await db.getAll('books')).filter(b => !b.deleted)
        .sort((a, b) => (b.lastOpenedAt ?? b.addedAt) - (a.lastOpenedAt ?? a.addedAt))
    $('#empty').hidden = books.length > 0
    const grid = $('#grid'); grid.replaceChildren()
    for (const b of books) {
        const li = document.createElement('li'); li.className = 'card'
        let url = coverURLs.get(b.id)
        if (url === undefined) {
            const blob = await db.get('covers', b.id)
            url = blob ? URL.createObjectURL(blob) : null
            coverURLs.set(b.id, url)
        }
        li.innerHTML = `
          <button class="cover" aria-label="Open">
            ${url ? `<img src="${url}" alt="">` : `<div class="placeholder"><span></span></div>`}
            <span class="fmt">${b.format}</span>
          </button>
          <div class="meta">
            <div class="title"></div><div class="author"></div>
            <div class="bar-bg"><div class="bar-fg" style="width:${Math.round(b.progress * 100)}%"></div></div>
            <div class="row"><span>${Math.round(b.progress * 100)}%</span>
              <button class="remove" aria-label="Remove">Remove</button></div>
          </div>`
        li.querySelector('.title').textContent = b.title
        li.querySelector('.author').textContent = b.author
        const ph = li.querySelector('.placeholder span'); if (ph) ph.textContent = b.title
        li.querySelector('.cover').onclick = () => reader.open(b.id)
        li.querySelector('.remove').onclick = async () => {
            if (!confirm(`Remove “${b.title}” from this device?`)) return
            await db.delete('files', b.id); await db.delete('covers', b.id)
            await db.put('books', stamp({ ...b, deleted: true })) // tombstone for sync
            renderLibrary()
        }
        grid.append(li)
    }
    const est = await navigator.storage?.estimate?.()
    if (est) $('#storage-info').textContent =
        `${(est.usage / 1e6).toFixed(1)} MB used on this device` +
        (est.quota ? ` · ${(est.quota / 1e9).toFixed(1)} GB available` : '')
}

// ---------- Reader ----------
const readerCSS = () => {
    const dark = document.documentElement.dataset.theme === 'dark'
    return `
      html { color-scheme: ${dark ? 'dark' : 'light'}; }
      body { color: ${dark ? '#e8e4da' : '#1d1b17'} !important; background: none !important; }
      p, li, blockquote { line-height: 1.55; hyphens: auto; }
      a { color: ${dark ? '#d9b26f' : '#8a5a12'}; }`
}

const reader = {
    view: null, book: null, session: null, saveTimer: null,
    async open(id) {
        const meta = await db.get('books', id)
        const file = await db.get('files', id)
        if (!file) return toast('Book file is missing on this device')
        this.book = meta
        $('#reader-title').textContent = meta.title
        $('#library').hidden = true; $('#reader').hidden = false
        history.pushState({ reader: id }, '')

        const view = document.createElement('foliate-view')
        $('#view-wrap').prepend(view)
        this.view = view
        await view.open(file)
        view.renderer.setStyles?.(readerCSS())
        view.renderer.setAttribute?.('margin', '32px')
        view.renderer.setAttribute?.('max-column-count', '2')
        view.addEventListener('relocate', e => this.onRelocate(e.detail))
        await view.init({ lastLocation: meta.location ?? undefined, showTextStart: !meta.location })

        this.session = { start: Date.now(), startProgress: meta.progress }
        await db.put('books', stamp({ ...meta, lastOpenedAt: Date.now() }))
    },
    onRelocate(loc) {
        const progress = loc.fraction ?? 0
        $('#progress').value = progress
        $('#progress-label').textContent = `${Math.round(progress * 100)}%`
        // EPUB → CFI (exact spot); PDF/fixed-layout → page index
        const location = this.book.format === 'pdf' ? loc.section?.current ?? null : loc.cfi ?? null
        this.book = { ...this.book, location, progress }
        clearTimeout(this.saveTimer)
        this.saveTimer = setTimeout(() => db.put('books', stamp(this.book)), 400)
    },
    async close() {
        if (!this.view) return
        clearTimeout(this.saveTimer)
        await db.put('books', stamp(this.book))
        // Log the session — the raw material for all future stats
        const s = this.session
        if (s && Date.now() - s.start > 15_000) await db.put('events', stamp({
            id: crypto.randomUUID(), type: 'session', bookId: this.book.id,
            start: s.start, end: Date.now(),
            fromProgress: s.startProgress, toProgress: this.book.progress,
        }))
        this.view.close?.(); this.view.remove(); this.view = null
        $('#reader').hidden = true; $('#library').hidden = false
        renderLibrary()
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
// Save position if the tab is hidden/closed mid-read (important on Android)
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && reader.view) db.put('books', stamp(reader.book))
})

renderLibrary()
