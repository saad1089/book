// All stats are derived from two things: book records and session events.
// Nothing is stored pre-computed, so new stats can be added any time and they
// automatically work on your whole reading history.
import { db } from './db.js'

const DAY = 86_400_000
export const dayKey = t => new Date(t).toLocaleDateString('en-CA') // YYYY-MM-DD, local time
const monthKey = t => dayKey(t).slice(0, 7)

export const fmtDur = ms => {
    const m = Math.round(ms / 60_000)
    if (m < 60) return `${m}m`
    const h = Math.floor(m / 60), r = m % 60
    return h < 24 ? `${h}h ${r}m` : `${Math.floor(h / 24)}d ${h % 24}h`
}
const fmtDate = t => t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—'

export async function computeStats() {
    const books = (await db.getAll('books')).filter(b => !b.deleted)
    const sessions = (await db.getAll('events'))
        .filter(e => e.type === 'session' && !e.deleted && (e.activeMs ?? 0) > 0)
        .sort((a, b) => a.start - b.start)
    const bookById = new Map(books.map(b => [b.id, b]))
    const now = Date.now()

    // ---- per day
    const days = new Map()
    for (const s of sessions) {
        const k = dayKey(s.start)
        const d = days.get(k) ?? { ms: 0, pages: 0, sessions: 0, books: new Set() }
        d.ms += s.activeMs; d.pages += s.pagesRead ?? 0; d.sessions++; d.books.add(s.bookId)
        days.set(k, d)
    }

    // ---- streaks (a day counts if you read ≥ 1 minute)
    const readDays = [...days].filter(([, d]) => d.ms >= 60_000).map(([k]) => k).sort()
    let longest = 0, run = 0, prev = null
    for (const k of readDays) {
        run = prev && (new Date(k) - new Date(prev)) === DAY ? run + 1 : 1
        longest = Math.max(longest, run); prev = k
    }
    let current = 0
    const set = new Set(readDays)
    for (let t = set.has(dayKey(now)) ? now : now - DAY; set.has(dayKey(t)); t -= DAY) current++

    // ---- per book
    const perBook = books.map(b => {
        const ss = sessions.filter(s => s.bookId === b.id)
        const ms = ss.reduce((a, s) => a + s.activeMs, 0)
        const pages = ss.reduce((a, s) => a + (s.pagesRead ?? 0), 0)
        const startedAt = b.startedAt ?? ss[0]?.start ?? null
        return {
            id: b.id, title: b.title, author: b.author, format: b.format,
            progress: b.progress, totalPages: b.totalPages ?? null,
            ms, pages, sessions: ss.length, startedAt, finishedAt: b.finishedAt ?? null,
            daysToFinish: b.finishedAt && startedAt ? Math.max(1, Math.ceil((b.finishedAt - startedAt) / DAY)) : null,
            pagesPerHour: ms > 300_000 ? Math.round(pages / (ms / 3_600_000)) : null,
            lastReadAt: ss.at(-1)?.end ?? b.lastOpenedAt ?? null,
        }
    }).sort((a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0))

    // ---- totals
    const totalMs = sessions.reduce((a, s) => a + s.activeMs, 0)
    const totalPages = sessions.reduce((a, s) => a + (s.pagesRead ?? 0), 0)
    const finished = perBook.filter(b => b.finishedAt)
    const inRange = since => sessions.filter(s => s.start >= since)
    const sum = (ss, f) => ss.reduce((a, s) => a + f(s), 0)
    const startOf = unit => {
        const d = new Date(); d.setHours(0, 0, 0, 0)
        if (unit === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
        if (unit === 'month') d.setDate(1)
        if (unit === 'year') { d.setMonth(0); d.setDate(1) }
        return +d
    }
    const period = unit => {
        const since = startOf(unit), ss = inRange(since)
        return { ms: sum(ss, s => s.activeMs), pages: sum(ss, s => s.pagesRead ?? 0),
            finished: finished.filter(b => b.finishedAt >= since).length }
    }

    // ---- time-of-day & weekday patterns
    const byHour = Array(24).fill(0), byWeekday = Array(7).fill(0)
    for (const s of sessions) {
        byHour[new Date(s.start).getHours()] += s.activeMs
        byWeekday[(new Date(s.start).getDay() + 6) % 7] += s.activeMs
    }

    // ---- last 30 days series
    const last30 = []
    for (let i = 29; i >= 0; i--) {
        const k = dayKey(now - i * DAY)
        last30.push({ key: k, ms: days.get(k)?.ms ?? 0, pages: days.get(k)?.pages ?? 0 })
    }
    // ---- finished per month, last 12 months
    const months = []
    for (let i = 11; i >= 0; i--) {
        const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i)
        const k = monthKey(+d)
        months.push({ key: k, label: d.toLocaleDateString(undefined, { month: 'short' }),
            count: finished.filter(b => monthKey(b.finishedAt) === k).length })
    }

    const bestDay = [...days].sort((a, b) => b[1].ms - a[1].ms)[0]
    const longestSession = sessions.reduce((m, s) => s.activeMs > (m?.activeMs ?? 0) ? s : m, null)
    const peakHour = byHour.indexOf(Math.max(...byHour))
    const fastest = finished.filter(b => b.daysToFinish).sort((a, b) => a.daysToFinish - b.daysToFinish)[0]
    const activeDays = readDays.length

    return {
        books, sessions, perBook, days, last30, months, byHour, byWeekday, bookById,
        totals: {
            totalMs, totalPages, sessions: sessions.length,
            booksFinished: finished.length,
            inProgress: perBook.filter(b => !b.finishedAt && b.progress > 0.005).length,
            notStarted: perBook.filter(b => !b.finishedAt && b.progress <= 0.005).length,
            avgSessionMs: sessions.length ? totalMs / sessions.length : 0,
            pagesPerHour: totalMs > 300_000 ? Math.round(totalPages / (totalMs / 3_600_000)) : null,
            currentStreak: current, longestStreak: longest, activeDays,
            avgPerActiveDayMs: activeDays ? totalMs / activeDays : 0,
            avgDaysToFinish: finished.filter(b => b.daysToFinish).length
                ? Math.round(finished.reduce((a, b) => a + (b.daysToFinish ?? 0), 0) / finished.filter(b => b.daysToFinish).length) : null,
            bestDay: bestDay ? { key: bestDay[0], ms: bestDay[1].ms } : null,
            longestSession: longestSession ? { ms: longestSession.activeMs, title: bookById.get(longestSession.bookId)?.title } : null,
            peakHour: sessions.length ? peakHour : null,
            fastest: fastest ? { title: fastest.title, days: fastest.daysToFinish } : null,
            week: period('week'), month: period('month'), year: period('year'),
        },
    }
}

// ---------- Rendering ----------
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const hourLabel = h => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' })

function barChart({ data, value, label, tip, height = 150, ariaLabel }) {
    const max = Math.max(1, ...data.map(value))
    const n = data.length, W = 600, H = height, pad = 2
    const bw = W / n
    const bars = data.map((d, i) => {
        const h = value(d) ? Math.max(3, (value(d) / max) * (H - 4)) : 0
        const x = i * bw + pad / 2, w = bw - pad, y = H - h
        const r = Math.min(4, w / 2, h)
        const path = h ? `M${x},${H} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${H} Z` : ''
        return `<g class="bar" data-tip="${esc(tip(d))}">
          <rect x="${i * bw}" y="0" width="${bw}" height="${H}" fill="transparent"/>
          ${path ? `<path d="${path}"/>` : ''}</g>`
    }).join('')
    const ticks = data.map((d, i) => label(d, i) ? `<span style="left:${((i + 0.5) / n) * 100}%">${esc(label(d, i))}</span>` : '').join('')
    return `<div class="chart" role="img" aria-label="${esc(ariaLabel)}">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" height="${H}">
        <line x1="0" x2="${W}" y1="${H - 0.5}" y2="${H - 0.5}" class="baseline"/>${bars}</svg>
      <div class="ticks">${ticks}</div></div>`
}

export function renderStats(el, s) {
    const t = s.totals
    if (!s.sessions.length) {
        el.querySelector('#stats-body').innerHTML = `<p class="empty-note">No reading tracked yet. Open a book and read for a bit — every session is recorded and your stats will build up here.</p>`
        return
    }
    const tile = (label, value, sub = '') =>
        `<div class="tile"><div class="tile-label">${label}</div><div class="tile-value">${value}</div>${sub ? `<div class="tile-sub">${sub}</div>` : ''}</div>`
    const p = (o, name) => `<div class="period"><div class="tile-label">${name}</div>
      <div class="period-row"><b>${fmtDur(o.ms)}</b><span>${o.pages.toLocaleString()} pages</span><span>${o.finished} finished</span></div></div>`

    el.querySelector('#stats-body').innerHTML = `
      <div class="periods">${p(t.week, 'This week')}${p(t.month, 'This month')}${p(t.year, 'This year')}</div>
      <div class="tiles">
        ${tile('Total reading time', fmtDur(t.totalMs), `${t.sessions} session${t.sessions === 1 ? "" : "s"}`)}
        ${tile('Pages read', t.totalPages.toLocaleString(), t.pagesPerHour ? `${t.pagesPerHour} pages/hour` : '')}
        ${tile('Books finished', t.booksFinished, `${t.inProgress} in progress · ${t.notStarted} not started`)}
        ${tile('Current streak', `${t.currentStreak} day${t.currentStreak === 1 ? '' : 's'}`, `Longest: ${t.longestStreak}`)}
        ${tile('Avg. session', fmtDur(t.avgSessionMs), t.longestSession ? `Longest: ${fmtDur(t.longestSession.ms)}` : '')}
        ${tile('Avg. per reading day', fmtDur(t.avgPerActiveDayMs), `${t.activeDays} day${t.activeDays === 1 ? '' : 's'} with reading`)}
        ${tile('Avg. time to finish', t.avgDaysToFinish ? `${t.avgDaysToFinish} day${t.avgDaysToFinish === 1 ? '' : 's'}` : '—', t.fastest ? `Fastest: ${esc(t.fastest.title)} (${t.fastest.days}d)` : '')}
        ${tile('Best day', t.bestDay ? fmtDur(t.bestDay.ms) : '—', t.bestDay ? fmtDate(new Date(t.bestDay.key + 'T12:00')) : '')}
        ${tile('Peak reading hour', t.peakHour != null ? hourLabel(t.peakHour) : '—')}
      </div>

      <h3>Minutes read · last 30 days</h3>
      ${barChart({ data: s.last30, value: d => d.ms, ariaLabel: 'Minutes read per day over the last 30 days',
          label: (d, i) => i % 7 === 1 ? new Date(d.key + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '',
          tip: d => `${new Date(d.key + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}: ${fmtDur(d.ms)} · ${d.pages} pages` })}

      <div class="two-col">
        <div><h3>When you read</h3>
        ${barChart({ data: s.byHour.map((ms, h) => ({ ms, h })), value: d => d.ms, height: 110, ariaLabel: 'Reading time by hour of day',
            label: d => d.h % 6 === 0 ? hourLabel(d.h) : '', tip: d => `${hourLabel(d.h)}: ${fmtDur(d.ms)} total` })}</div>
        <div><h3>Books finished · last 12 months</h3>
        ${barChart({ data: s.months, value: d => d.count, height: 110, ariaLabel: 'Books finished per month',
            label: (d, i) => i % 3 === 0 || i === 11 ? d.label : '', tip: d => `${d.label}: ${d.count} finished` })}</div>
      </div>

      <h3>By book</h3>
      <div class="table-wrap"><table>
        <thead><tr><th>Book</th><th>Progress</th><th>Time</th><th>Pages</th><th>Pages/hr</th><th>Started</th><th>Finished</th><th>Took</th></tr></thead>
        <tbody>${s.perBook.map(b => `<tr>
          <td><div class="t-title">${esc(b.title)}</div><div class="t-sub">${esc(b.author)}</div></td>
          <td>${Math.round(b.progress * 100)}%</td><td>${b.ms ? fmtDur(b.ms) : '—'}</td>
          <td>${b.pages || '—'}</td><td>${b.pagesPerHour ?? '—'}</td>
          <td>${fmtDate(b.startedAt)}</td><td>${fmtDate(b.finishedAt)}</td>
          <td>${b.daysToFinish ? `${b.daysToFinish}d` : '—'}</td></tr>`).join('')}</tbody>
      </table></div>`

    // Hover / tap tooltip
    const tipEl = el.querySelector('#chart-tip')
    el.querySelectorAll('.bar').forEach(g => {
        const show = e => {
            tipEl.textContent = g.dataset.tip; tipEl.hidden = false
            const r = g.getBoundingClientRect()
            tipEl.style.left = `${r.left + r.width / 2}px`; tipEl.style.top = `${r.top + scrollY}px`
            el.querySelectorAll('.bar.on').forEach(x => x.classList.remove('on')); g.classList.add('on')
        }
        g.addEventListener('pointerenter', show); g.addEventListener('click', show)
        g.addEventListener('pointerleave', () => { tipEl.hidden = true; g.classList.remove('on') })
    })
}

// ---------- Spreadsheet export ----------
async function loadXLSX() {
    if (window.XLSX) return window.XLSX
    await new Promise((res, rej) => {
        const s = document.createElement('script'); s.src = 'lib/xlsx.mini.min.js'
        s.onload = res; s.onerror = rej; document.head.append(s)
    })
    return window.XLSX
}

// Excel date serial in local time (avoids the timezone/NaN issues of raw Date cells)
const iso = t => t ? (t - new Date(t).getTimezoneOffset() * 60_000) / DAY + 25569 : ''
const DATE_COLS = new Set(['Started', 'Finished', 'Last read', 'Start', 'End', 'Date'])
const num = n => Number.isFinite(n) ? n : ''
const mins = ms => Math.round(ms / 6000) / 10

export async function buildWorkbook() {
    const s = await computeStats(), t = s.totals
    const XLSX = await loadXLSX()
    const wb = XLSX.utils.book_new()
    const add = (name, rows, widths) => {
        const ws = XLSX.utils.json_to_sheet(rows)
        const range = XLSX.utils.decode_range(ws['!ref'] ?? 'A1')
        for (let c = range.s.c; c <= range.e.c; c++) {
            const head = ws[XLSX.utils.encode_cell({ r: 0, c })]?.v
            if (!DATE_COLS.has(head)) continue
            for (let r = 1; r <= range.e.r; r++) {
                const cell = ws[XLSX.utils.encode_cell({ r, c })]
                if (cell?.t === 'n') cell.z = head === 'Date' ? 'yyyy-mm-dd' : 'yyyy-mm-dd hh:mm'
            }
        }
        if (widths) ws['!cols'] = widths.map(w => ({ wch: w }))
        XLSX.utils.book_append_sheet(wb, ws, name)
    }
    add('Summary', [
        ['Total reading time (hours)', Math.round(t.totalMs / 36e4) / 10],
        ['Pages read', t.totalPages], ['Sessions', t.sessions],
        ['Books finished', t.booksFinished], ['Books in progress', t.inProgress], ['Books not started', t.notStarted],
        ['Average session (min)', mins(t.avgSessionMs)], ['Pages per hour', t.pagesPerHour ?? ''],
        ['Current streak (days)', t.currentStreak], ['Longest streak (days)', t.longestStreak],
        ['Days with reading', t.activeDays], ['Avg. minutes per reading day', mins(t.avgPerActiveDayMs)],
        ['Avg. days to finish a book', t.avgDaysToFinish ?? ''],
        ['This week (min)', mins(t.week.ms)], ['This month (min)', mins(t.month.ms)], ['This year (min)', mins(t.year.ms)],
        ['Pages this year', t.year.pages], ['Books finished this year', t.year.finished],
        ['Exported', new Date().toLocaleString()],
    ].map(([Stat, Value]) => ({ Stat, Value })), [32, 22])
    add('Books', s.perBook.map(b => ({
        Title: b.title, Author: b.author, Format: b.format.toUpperCase(),
        'Progress %': Math.round(b.progress * 1000) / 10, 'Total pages': b.totalPages ?? '',
        'Minutes read': mins(b.ms), 'Pages read': b.pages, Sessions: b.sessions, 'Pages/hour': b.pagesPerHour ?? '',
        Started: iso(b.startedAt), Finished: iso(b.finishedAt), 'Days to finish': b.daysToFinish ?? '',
        'Last read': iso(b.lastReadAt),
    })), [36, 22, 8, 11, 11, 13, 11, 9, 11, 18, 18, 13, 18])
    add('Sessions', s.sessions.map(e => ({
        Book: s.bookById.get(e.bookId)?.title ?? '(removed)', Start: iso(e.start), End: iso(e.end),
        'Active minutes': mins(e.activeMs), 'Pages read': e.pagesRead ?? 0,
        'From page': num(e.fromPage), 'To page': num(e.toPage),
        'From %': num(Math.round(e.fromProgress * 1000) / 10), 'To %': num(Math.round(e.toProgress * 1000) / 10),
    })), [36, 18, 18, 14, 11, 10, 10, 9, 9])
    add('Daily', [...s.days].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([k, d]) => ({
        Date: iso(+new Date(k + 'T00:00')), Minutes: mins(d.ms), Pages: d.pages, Sessions: d.sessions, 'Books read': d.books.size,
    })), [14, 10, 10, 10, 11])
    const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' })
    return new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}
