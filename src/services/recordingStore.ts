import type { Story } from '../types'

/**
 * Keeps each recording on the device (IndexedDB) until its story is saved,
 * so a failed upload, reload or closed tab never loses the audio.
 */
const STORE = 'recordings'

function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('storyTime', 1)
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: 'id' })
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction(STORE, mode)
      const request = action(tx.objectStore(STORE))
      tx.oncomplete = () => { db.close(); resolve(request.result) }
      tx.onerror = () => { db.close(); reject(tx.error) }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  })
}

export async function saveRecording(story: Story): Promise<void> {
  await run('readwrite', store => store.put(story))
}

export async function getRecording(storyId: string): Promise<Story | null> {
  try {
    return (await run<Story | undefined>('readonly', store => store.get(storyId))) ?? null
  } catch (err) {
    console.error('Could not read saved recording:', err)
    return null
  }
}

export async function getFirstRecording(): Promise<Story | null> {
  try {
    const all = await run<Story[]>('readonly', store => store.getAll())
    return all[0] ?? null
  } catch (err) {
    console.error('Could not read saved recordings:', err)
    return null
  }
}

export async function deleteRecording(storyId: string): Promise<void> {
  try {
    await run('readwrite', store => store.delete(storyId))
  } catch (err) {
    console.error('Could not delete saved recording:', err)
  }
}
