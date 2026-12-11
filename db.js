// Tiny IndexedDB wrapper. This is the app's source of truth (local-first).
// Stores:
//   books    – metadata + reading position (small, will be synced)
//   files    – the actual book files as Blobs (large, synced rarely)
//   covers   – cover image Blobs
//   events   – append-only reading log (sessions); stats are derived from this
const DB_NAME = 'shelf'
const DB_VERSION = 1

let dbPromise
function open() {
    dbPromise ??= new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
            const db = req.result
            const books = db.createObjectStore('books', { keyPath: 'id' })
            books.createIndex('updatedAt', 'updatedAt')
            db.createObjectStore('files')
            db.createObjectStore('covers')
            const events = db.createObjectStore('events', { keyPath: 'id' })
            events.createIndex('bookId', 'bookId')
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
    })
    return dbPromise
}

const wrap = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
})

async function store(name, mode = 'readonly') {
    const db = await open()
    return db.transaction(name, mode).objectStore(name)
}

export const db = {
    get: async (s, key) => wrap((await store(s)).get(key)),
    getAll: async s => wrap((await store(s)).getAll()),
    keys: async s => wrap((await store(s)).getAllKeys()),
    put: async (s, value, key) => wrap((await store(s, 'readwrite')).put(value, key)),
    delete: async (s, key) => wrap((await store(s, 'readwrite')).delete(key)),
}

// Every record carries these fields so sync can be added later:
// updatedAt (ms timestamp), deviceId, deleted (tombstone instead of hard delete)
export const deviceId = (() => {
    let id = localStorage.getItem('deviceId')
    if (!id) localStorage.setItem('deviceId', id = crypto.randomUUID())
    return id
})()

export const stamp = obj => ({ ...obj, updatedAt: Date.now(), deviceId })
