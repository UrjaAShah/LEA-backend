// The two LEA file stores: a folder (real files in a temp directory) and Google Drive (the Drive
// REST API faked at the fetch level).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { FolderFileStore } from '../src/services/lea/fileStore';
import { GoogleDriveFileStore } from '../src/services/lea/googleDriveStore';

const readAll = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

const PDF = Buffer.from('%PDF-1.4 notice');

describe('FolderFileStore', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'eyoris-lea-files-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('says what is missing', () => {
    expect(new FolderFileStore('').problem()).toBe('LEA_FILES_DIR is not set');
    expect(new FolderFileStore('lea-files').problem()).toBe('LEA_FILES_DIR must be an absolute path');
    expect(new FolderFileStore(root).problem()).toBeNull();
  });

  it('prepare() creates LEA/incoming and LEA/outgoing', async () => {
    await expect(new FolderFileStore(root).prepare()).resolves.toEqual([path.join(root, 'LEA', 'incoming'), path.join(root, 'LEA', 'outgoing')]);
    expect(fs.statSync(path.join(root, 'LEA', 'incoming')).isDirectory()).toBe(true);
    expect(fs.statSync(path.join(root, 'LEA', 'outgoing')).isDirectory()).toBe(true);
    await expect(new FolderFileStore('').prepare()).rejects.toThrow('LEA_FILES_DIR is not set');
  });

  it('stores a file one folder per mail, and opens it again', async () => {
    const store = new FolderFileStore(root);

    const saved = await store.save({ folders: ['incoming', '2026-12-22', 'mail-1'], name: 'f1.pdf', contentType: 'application/pdf', content: PDF });

    expect(saved).toEqual({ provider: 'FOLDER', path: path.join(root, 'LEA', 'incoming', '2026-12-22', 'mail-1', 'f1.pdf'), fileId: null, url: null });
    expect(fs.readFileSync(saved.path)).toEqual(PDF);
    await expect(readAll(await store.open({ storagePath: saved.path }))).resolves.toEqual(PDF);
  });

  it('never overwrites a stored file (the same bytes again are fine: a retry after a crash)', async () => {
    const store = new FolderFileStore(root);
    const file = { folders: ['incoming', '2026-12-22', 'mail-1'], name: 'f1.pdf', contentType: 'application/pdf', content: PDF };
    await store.save(file);

    await expect(store.save(file)).resolves.toMatchObject({ provider: 'FOLDER' });
    await expect(store.save({ ...file, content: Buffer.from('something else') })).rejects.toThrow('A different file already exists');
    expect(fs.readFileSync(path.join(root, 'LEA', 'incoming', '2026-12-22', 'mail-1', 'f1.pdf'))).toEqual(PDF);
  });

  it('refuses to store when LEA_FILES_DIR is not set', async () => {
    await expect(new FolderFileStore('').save({ folders: [], name: 'x', contentType: 'text/plain', content: PDF })).rejects.toThrow('LEA_FILES_DIR is not set');
  });
});

describe('GoogleDriveFileStore', () => {
  const SETTINGS = { clientId: 'cid', clientSecret: 'secret', refreshToken: 'refresh', topFolder: 'LEA' };
  type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

  /** A fake Drive: "LEA" already exists in My Drive; other folders are created on demand */
  function fakeDrive(opts: { tokenStatus?: number; uploadStatus?: number } = {}) {
    const calls: Call[] = [];
    const folders = new Map<string, string>([["LEA|root", 'lea-id']]);
    let n = 0;
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
    const http = jest.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const call = { url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: init.body };
      calls.push(call);
      if (url.startsWith('https://oauth2.googleapis.com/token')) {
        return opts.tokenStatus ? json({ error: 'invalid_grant' }, opts.tokenStatus) : json({ access_token: 'tok', expires_in: 3600 });
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && call.method === 'GET') {
        const q = new URL(url).searchParams.get('q')!;
        const [, name, parent] = q.match(/^name = '(.*)' and '(.*)' in parents/)!;
        const id = folders.get(`${name.replace(/\\'/g, "'")}|${parent}`);
        return json({ files: id ? [{ id }] : [] });
      }
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?fields=id') && call.method === 'POST') {
        const meta = JSON.parse(String(init.body));
        const id = `folder-${++n}`;
        folders.set(`${meta.name}|${meta.parents[0]}`, id);
        return json({ id });
      }
      if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable')) {
        return opts.uploadStatus ? new Response('{"error":{"message":"Insufficient permissions"}}', { status: opts.uploadStatus }) : new Response(null, { status: 200, headers: { Location: `https://upload.example/session-${++n}` } });
      }
      if (url.startsWith('https://upload.example/session-')) return json({ id: `file-${n}` });
      if (url.includes('?fields=id,webViewLink')) {
        const id = url.split('/files/')[1].split('?')[0];
        return json({ id, webViewLink: `https://drive.google.com/file/d/${id}/view?usp=drivesdk` });
      }
      if (url.includes('?alt=media')) return new Response(PDF);
      throw new Error(`unexpected call ${call.method} ${url}`);
    });
    return { http, calls, folders };
  }

  it('says which settings are missing', () => {
    const store = new GoogleDriveFileStore({ ...SETTINGS, clientSecret: '', refreshToken: '' });
    expect(store.problem()).toBe('Google Drive is not set up: LEA_GDRIVE_CLIENT_SECRET, LEA_GDRIVE_REFRESH_TOKEN not set');
    expect(new GoogleDriveFileStore(SETTINGS).problem()).toBeNull();
  });

  it('creates the missing folders, uploads the file, and returns its path, id and link', async () => {
    const { http, calls, folders } = fakeDrive();
    const store = new GoogleDriveFileStore(SETTINGS, http as unknown as typeof fetch);

    const saved = await store.save({ folders: ['incoming', '2026-12-22', 'mail-1'], name: 'f1.pdf', contentType: 'application/pdf', content: PDF });

    expect(saved).toEqual({
      provider: 'GDRIVE',
      path: 'My Drive/LEA/incoming/2026-12-22/mail-1/f1.pdf',
      fileId: expect.stringMatching(/^file-/),
      url: expect.stringMatching(/^https:\/\/drive\.google\.com\/file\/d\/file-.*\/view/),
    });
    // "LEA" was found, the three folders below it created in order
    expect(folders.get('incoming|lea-id')).toBeDefined();
    expect(folders.get(`2026-12-22|${folders.get('incoming|lea-id')}`)).toBeDefined();
    const upload = calls.find((c) => c.url.includes('uploadType=resumable'))!;
    expect(upload.headers).toMatchObject({ 'X-Upload-Content-Type': 'application/pdf', 'X-Upload-Content-Length': String(PDF.length), Authorization: 'Bearer tok' });
    expect(JSON.parse(String(upload.body))).toEqual({ name: 'f1.pdf', parents: [folders.get(`mail-1|${folders.get(`2026-12-22|${folders.get('incoming|lea-id')}`)}`)] });
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(Buffer.from(put.body as Uint8Array)).toEqual(PDF);
    // The sign-in asks for a token with the refresh token
    const tokenCall = calls[0];
    expect(String(tokenCall.body)).toContain('grant_type=refresh_token');
    expect(String(tokenCall.body)).toContain('refresh_token=refresh');
  });

  it('prepare() creates LEA/incoming and LEA/outgoing once', async () => {
    const { http, folders } = fakeDrive();
    const store = new GoogleDriveFileStore(SETTINGS, http as unknown as typeof fetch);

    await expect(store.prepare()).resolves.toEqual(['My Drive/LEA/incoming', 'My Drive/LEA/outgoing']);
    expect(folders.get('incoming|lea-id')).toBeDefined();
    expect(folders.get('outgoing|lea-id')).toBeDefined();
    const calls = http.mock.calls.length;
    await store.prepare();
    expect(http.mock.calls.length).toBe(calls);
  });

  it('reuses the token and the folders it already knows', async () => {
    const { http, calls } = fakeDrive();
    const store = new GoogleDriveFileStore(SETTINGS, http as unknown as typeof fetch);
    const file = { folders: ['incoming', '2026-12-22', 'mail-1'], name: 'a.eml', contentType: 'message/rfc822', content: PDF };

    await store.save(file);
    const before = calls.length;
    await store.save({ ...file, name: 'b.pdf' });

    const second = calls.slice(before);
    expect(second.map((c) => c.method)).toEqual(['POST', 'PUT', 'GET']);
    expect(calls.filter((c) => c.url.startsWith('https://oauth2.googleapis.com/token'))).toHaveLength(1);
  });

  it('escapes quotes in folder names it searches for', async () => {
    const { http, calls } = fakeDrive();
    const store = new GoogleDriveFileStore({ ...SETTINGS, topFolder: "LEA's files" }, http as unknown as typeof fetch);

    await store.save({ folders: [], name: 'x.pdf', contentType: 'application/pdf', content: PDF });

    const search = calls.find((c) => c.url.includes('?q=') || c.url.includes('&q='))!;
    expect(new URL(search.url).searchParams.get('q')).toContain("name = 'LEA\\'s files'");
  });

  it('turns a refused sign-in and a Drive error into readable reasons', async () => {
    const refused = new GoogleDriveFileStore(SETTINGS, fakeDrive({ tokenStatus: 400 }).http as unknown as typeof fetch);
    await expect(refused.save({ folders: [], name: 'x', contentType: 'text/plain', content: PDF })).rejects.toThrow('Google refused the Drive sign-in (400 invalid_grant): run npm run lea:drive-signin again');

    const forbidden = new GoogleDriveFileStore(SETTINGS, fakeDrive({ uploadStatus: 403 }).http as unknown as typeof fetch);
    await expect(forbidden.save({ folders: [], name: 'x', contentType: 'text/plain', content: PDF })).rejects.toThrow('Google Drive error 403: {"error":{"message":"Insufficient permissions"}}');
  });

  it('refuses to store when not set up', async () => {
    const { http } = fakeDrive();
    const store = new GoogleDriveFileStore({ ...SETTINGS, refreshToken: '' }, http as unknown as typeof fetch);
    await expect(store.save({ folders: [], name: 'x', contentType: 'text/plain', content: PDF })).rejects.toThrow('Google Drive is not set up');
    expect(http).not.toHaveBeenCalled();
  });

  it('opens a stored file by its Drive id', async () => {
    const { http, calls } = fakeDrive();
    const store = new GoogleDriveFileStore(SETTINGS, http as unknown as typeof fetch);

    await expect(readAll(await store.open({ storagePath: 'My Drive/LEA/x.pdf', storageFileId: 'file-9' }))).resolves.toEqual(PDF);
    expect(calls.at(-1)!.url).toBe('https://www.googleapis.com/drive/v3/files/file-9?alt=media');
    await expect(store.open({ storagePath: 'x', storageFileId: null })).rejects.toThrow('no Google Drive file ID');
  });
});
