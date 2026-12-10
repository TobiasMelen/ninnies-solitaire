/**
 * The player's own song, kept on the device (in IndexedDB: it's far too big for localStorage)
 * so it only has to be picked once. It never leaves the device.
 */
export interface OwnSong {
  name: string;
  data: ArrayBuffer;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('ninnies-dance', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('song');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveSong(song: OwnSong): Promise<void> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('song', 'readwrite');
    tx.objectStore('song').put(song, 'own');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadSong(): Promise<OwnSong | null> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const req = db.transaction('song').objectStore('song').get('own');
    req.onsuccess = () => resolve((req.result as OwnSong | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}
