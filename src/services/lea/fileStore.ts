import fs from 'fs';
import path from 'path';
import type { Readable } from 'stream';
import type { LeaStorageProvider } from '@prisma/client';
import { env } from '../../config/env';
import type { LeaStorageStatus } from '../../types/lea';
import { GoogleDriveFileStore } from './googleDriveStore';

// Where the files of LEA mails are stored: the whole mail (original.eml) and each attachment.
// LEA_FILE_STORAGE picks the store; each file row records which store holds it, so files stored
// before a switch can still be opened. Mails received and replies sent are kept apart, by date,
// one folder per mail:
//   LEA/incoming/<yyyy-mm-dd>/<mail id>/<file id>.<ext>
//   LEA/outgoing/<yyyy-mm-dd>/...             (replies, when they are built)

import { INCOMING_FOLDER, OUTGOING_FOLDER } from './storageLayout';

export { INCOMING_FOLDER, OUTGOING_FOLDER };

export interface StoredFile {
  provider: LeaStorageProvider;
  /** Full path, e.g. D:\lea-files\LEA\incoming\2026-12-22\<mail id>\<id>.pdf or My Drive/LEA/incoming/2026-12-22/<mail id>/<id>.pdf */
  path: string;
  /** Google Drive file ID (null for a folder) */
  fileId: string | null;
  /** Google Drive link (null for a folder) */
  url: string | null;
}

export interface FileToStore {
  /** Folders below the store's top folder, e.g. ['incoming', '2026-12-22', '<mail id>'] */
  folders: string[];
  /** File name in storage, e.g. '<file id>.pdf' */
  name: string;
  contentType: string;
  content: Buffer;
}

export interface LeaFileStore {
  readonly provider: LeaStorageProvider;
  /** null when ready; otherwise what is missing, in words for the desk */
  problem(): string | null;
  /** Creates LEA/incoming and LEA/outgoing if missing; returns their full paths */
  prepare(): Promise<string[]>;
  save(file: FileToStore): Promise<StoredFile>;
  open(file: { storagePath: string; storageFileId: string | null }): Promise<Readable>;
}

/** Files under LEA_FILES_DIR/LEA/... on a local disk or a mounted share */
export class FolderFileStore implements LeaFileStore {
  readonly provider = 'FOLDER' as const;

  constructor(private readonly root: string) {}

  problem(): string | null {
    if (!this.root) return 'LEA_FILES_DIR is not set';
    if (!path.isAbsolute(this.root)) return 'LEA_FILES_DIR must be an absolute path';
    return null;
  }

  async prepare(): Promise<string[]> {
    const problem = this.problem();
    if (problem) throw new Error(problem);
    const dirs = [INCOMING_FOLDER, OUTGOING_FOLDER].map((sub) => path.join(this.root, 'LEA', sub));
    for (const dir of dirs) await fs.promises.mkdir(dir, { recursive: true });
    return dirs;
  }

  async save(file: FileToStore): Promise<StoredFile> {
    const problem = this.problem();
    if (problem) throw new Error(problem);
    const dir = path.join(this.root, 'LEA', ...file.folders);
    await fs.promises.mkdir(dir, { recursive: true });
    const full = path.join(dir, file.name);
    // 'wx': never overwrite a stored file
    await fs.promises.writeFile(full, file.content, { flag: 'wx' }).catch(async (err: NodeJS.ErrnoException) => {
      // A retry after a crash between writing the file and saving its row: same name, same bytes
      if (err.code !== 'EEXIST') throw err;
      const existing = await fs.promises.readFile(full);
      if (!existing.equals(file.content)) throw new Error(`A different file already exists at ${full}`);
    });
    return { provider: 'FOLDER', path: full, fileId: null, url: null };
  }

  async open(file: { storagePath: string }): Promise<Readable> {
    await fs.promises.access(file.storagePath, fs.constants.R_OK);
    return fs.createReadStream(file.storagePath);
  }
}

const stores = new Map<LeaStorageProvider, LeaFileStore>();

export function getFileStore(provider: LeaStorageProvider): LeaFileStore {
  let store = stores.get(provider);
  if (!store) {
    store = provider === 'GDRIVE'
      ? new GoogleDriveFileStore({
          clientId: env.LEA_GDRIVE_CLIENT_ID,
          clientSecret: env.LEA_GDRIVE_CLIENT_SECRET,
          refreshToken: env.LEA_GDRIVE_REFRESH_TOKEN,
          topFolder: env.LEA_GDRIVE_FOLDER,
        })
      : new FolderFileStore(env.LEA_FILES_DIR.trim());
    stores.set(provider, store);
  }
  return store;
}

/** The store new files go to (LEA_FILE_STORAGE) */
export function currentFileStore(): LeaFileStore {
  return getFileStore(env.LEA_FILE_STORAGE === 'gdrive' ? 'GDRIVE' : 'FOLDER');
}

export function storageStatus(): LeaStorageStatus {
  const store = currentFileStore();
  const problem = store.problem();
  return { provider: store.provider, ready: !problem, problem };
}
