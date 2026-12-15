/*
 * Local lesson storage for the tutor's browser (IndexedDB).
 *
 *  - workspaces: the live board for each room, so a student's recurring
 *    room always reopens where you left off.
 *  - lessons: one entry per room per day, so earlier lessons can be reopened.
 *  - files: PDF bytes, stored once and shared by workspaces and lessons.
 *
 * Nothing here leaves the device.
 */

export type StoredDocument = {
  id: string;
  kind: "sample" | "blank" | "pdf" | "slides";
  name: string;
  fileKey?: string;
};

export type WorkspaceData = {
  documents: StoredDocument[];
  activeDocumentId: string;
  annotations: unknown[];
  images: unknown[];
  textBoxes: unknown[];
  paper: Record<string, unknown>;
};

export type WorkspaceRecord = WorkspaceData & {
  room: string;
  updatedAt: number;
};

export type LessonRecord = WorkspaceData & {
  id: string;
  room: string;
  studentName: string;
  title: string;
  startedAt: number;
  updatedAt: number;
};

export type SavedStudent = {
  id: string;
  name: string;
  code: string;
};

const DB_NAME = "arafatrais-tutoring";
const DB_VERSION = 1;
const STUDENTS_KEY = "arafatrais-tutoring-students";

let databasePromise: Promise<IDBDatabase> | null = null;

function openDatabase() {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable"));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("workspaces")) {
        database.createObjectStore("workspaces", { keyPath: "room" });
      }
      if (!database.objectStoreNames.contains("lessons")) {
        const lessons = database.createObjectStore("lessons", { keyPath: "id" });
        lessons.createIndex("updatedAt", "updatedAt");
      }
      if (!database.objectStoreNames.contains("files")) {
        database.createObjectStore("files");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  databasePromise.catch(() => {
    databasePromise = null;
  });
  return databasePromise;
}

async function run<T>(
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = action(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

// Name and size identify a PDF well enough here, and unlike lastModified they
// survive a round trip through storage, so each file is only stored once.
export function fileKeyFor(file: File) {
  return `${file.name}:${file.size}`;
}

export async function saveFile(key: string, file: Blob) {
  const existing = await run<Blob | undefined>("files", "readonly", (store) => store.get(key));
  if (existing) return;
  await run("files", "readwrite", (store) => store.put(file, key));
}

export async function loadFile(key: string) {
  return run<Blob | undefined>("files", "readonly", (store) => store.get(key));
}

export async function saveWorkspace(record: WorkspaceRecord) {
  await run("workspaces", "readwrite", (store) => store.put(record));
}

export async function loadWorkspace(room: string) {
  return run<WorkspaceRecord | undefined>("workspaces", "readonly", (store) => store.get(room));
}

export function lessonIdFor(room: string, date = new Date()) {
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return `${room}:${day}`;
}

export async function getLesson(id: string) {
  return run<LessonRecord | undefined>("lessons", "readonly", (store) => store.get(id));
}

export async function saveLesson(record: LessonRecord) {
  await run("lessons", "readwrite", (store) => store.put(record));
}

export async function listLessons() {
  const lessons = await run<LessonRecord[]>("lessons", "readonly", (store) => store.getAll());
  return lessons.sort((left, right) => right.updatedAt - left.updatedAt);
}

export async function deleteLesson(id: string) {
  await run("lessons", "readwrite", (store) => store.delete(id));
}

export function loadStudents(): SavedStudent[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STUDENTS_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedStudent =>
        Boolean(item && typeof item === "object" && "name" in item && "code" in item && "id" in item),
    );
  } catch {
    return [];
  }
}

export function saveStudents(students: SavedStudent[]) {
  try {
    window.localStorage.setItem(STUDENTS_KEY, JSON.stringify(students));
  } catch {
    // Best effort; the list is small.
  }
}

/** A stable, hard-to-guess room code that still hints at who it is for. */
export function createStudentCode(name: string) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const prefix = name
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .replace(/[IO]/g, "")
    .slice(0, 3);
  const random = Array.from(
    { length: 8 - prefix.length },
    () => alphabet[Math.floor(Math.random() * alphabet.length)],
  ).join("");
  return `${prefix}${random}`;
}

/** Asks the browser to keep these boards when the disk runs low. */
export async function keepStorage() {
  try {
    if (await navigator.storage?.persisted?.()) return true;
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}

// A note outside the database that a room's board was saved, so a database
// the browser has cleared can be told apart from a room that is new.
const SAVED_KEY = "arafatrais-tutoring-saved-rooms";

function savedRooms(): string[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(SAVED_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((room) => typeof room === "string") : [];
  } catch {
    return [];
  }
}

export function wasSaved(room: string) {
  return savedRooms().includes(room);
}

export function markSaved(room: string) {
  const rooms = savedRooms();
  if (rooms.includes(room)) return;
  try {
    window.localStorage.setItem(SAVED_KEY, JSON.stringify([...rooms, room].slice(-200)));
  } catch {
    // Best effort.
  }
}
