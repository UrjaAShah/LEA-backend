import { Readable } from 'stream';
import type { ReadableStream as WebReadableStream } from 'stream/web';
import type { FileToStore, LeaFileStore, StoredFile } from './fileStore';
import { INCOMING_FOLDER, OUTGOING_FOLDER } from './storageLayout';

// LEA files in Google Drive (the LEA mailbox account's "My Drive"), through the Drive REST API.
// Signs in with an OAuth refresh token made once by `npm run lea:drive-signin`, with the
// drive.file scope: the backend sees only the folders and files it created, nothing else in
// that Drive. Anyone with access to that Drive can open the files, so it must not be shared.

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const TIMEOUT_MS = 120_000;

export interface DriveSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Top folder in My Drive, e.g. "LEA" */
  topFolder: string;
}

type Fetch = typeof fetch;

/** A name inside a Drive search query: quotes and backslashes escaped */
const quoted = (name: string) => `'${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export class GoogleDriveFileStore implements LeaFileStore {
  readonly provider = 'GDRIVE' as const;
  private token: { value: string; expiresAt: number } | null = null;
  private readonly folderIds = new Map<string, string>();

  constructor(private readonly settings: DriveSettings, private readonly http: Fetch = (input, init) => fetch(input, init)) {}

  problem(): string | null {
    const missing = [
      !this.settings.clientId && 'LEA_GDRIVE_CLIENT_ID',
      !this.settings.clientSecret && 'LEA_GDRIVE_CLIENT_SECRET',
      !this.settings.refreshToken && 'LEA_GDRIVE_REFRESH_TOKEN',
    ].filter(Boolean);
    return missing.length ? `Google Drive is not set up: ${missing.join(', ')} not set` : null;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const res = await this.http(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
        refresh_token: this.settings.refreshToken,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !body.access_token) {
      throw new Error(`Google refused the Drive sign-in (${res.status}${body.error ? ` ${body.error}` : ''}): run npm run lea:drive-signin again`);
    }
    this.token = { value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
    return this.token.value;
  }

  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    const res = await this.http(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${await this.accessToken()}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
      throw new Error(`Google Drive error ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return res;
  }

  /** The id of My Drive/<a>/<b>/..., creating the folders that are missing */
  private async folderId(names: string[]): Promise<string> {
    let parent = 'root';
    let key = '';
    for (const name of names) {
      key += `/${name}`;
      const known = this.folderIds.get(key);
      if (known) {
        parent = known;
        continue;
      }
      const q = `name = ${quoted(name)} and ${quoted(parent)} in parents and mimeType = '${FOLDER_TYPE}' and trashed = false`;
      const found = (await (await this.call(`${FILES_URL}?${new URLSearchParams({ q, fields: 'files(id)', spaces: 'drive' })}`)).json()) as { files?: { id: string }[] };
      let id = found.files?.[0]?.id;
      if (!id) {
        const created = (await (await this.call(`${FILES_URL}?fields=id`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, mimeType: FOLDER_TYPE, parents: [parent] }),
        })).json()) as { id?: string };
        if (!created.id) throw new Error(`Google Drive did not create the folder ${key}`);
        id = created.id;
      }
      this.folderIds.set(key, id);
      parent = id;
    }
    return parent;
  }

  /** Creates the top folder and its incoming/ and outgoing/ folders if missing; returns their paths */
  async prepare(): Promise<string[]> {
    const problem = this.problem();
    if (problem) throw new Error(problem);
    const top = this.settings.topFolder || 'LEA';
    const paths: string[] = [];
    for (const sub of [INCOMING_FOLDER, OUTGOING_FOLDER]) {
      await this.folderId([top, sub]);
      paths.push(['My Drive', top, sub].join('/'));
    }
    return paths;
  }

  async save(file: FileToStore): Promise<StoredFile> {
    const problem = this.problem();
    if (problem) throw new Error(problem);
    const folders = [this.settings.topFolder || 'LEA', ...file.folders];
    const parent = await this.folderId(folders);
    // A resumable upload sent in one request: works for any size (a simple upload stops at 5 MB)
    const session = await this.call(`${UPLOAD_URL}?uploadType=resumable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': file.contentType,
        'X-Upload-Content-Length': String(file.content.length),
      },
      body: JSON.stringify({ name: file.name, parents: [parent] }),
    });
    const uploadUrl = session.headers.get('location');
    if (!uploadUrl) throw new Error('Google Drive did not return an upload address');
    const uploaded = (await (await this.call(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': file.contentType },
      // A Buffer is a Uint8Array; newer TypeScript lib types want a plain ArrayBuffer-backed view
      body: new Uint8Array(file.content),
    })).json()) as { id?: string };
    if (!uploaded.id) throw new Error('Google Drive did not return the stored file');
    const meta = (await (await this.call(`${FILES_URL}/${encodeURIComponent(uploaded.id)}?fields=id,webViewLink`)).json()) as { webViewLink?: string };
    return {
      provider: 'GDRIVE',
      path: ['My Drive', ...folders, file.name].join('/'),
      fileId: uploaded.id,
      url: meta.webViewLink ?? `https://drive.google.com/file/d/${uploaded.id}/view`,
    };
  }

  async open(file: { storagePath: string; storageFileId: string | null }): Promise<Readable> {
    if (!file.storageFileId) throw new Error('This file has no Google Drive file ID');
    const res = await this.call(`${FILES_URL}/${encodeURIComponent(file.storageFileId)}?alt=media`);
    if (!res.body) throw new Error('Google Drive returned no content');
    return Readable.fromWeb(res.body as unknown as WebReadableStream);
  }
}
