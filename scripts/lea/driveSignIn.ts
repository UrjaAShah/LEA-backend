// One-time Google Drive sign-in for LEA file storage (LEA_FILE_STORAGE=gdrive).
//
//   npm run lea:drive-signin
//
// Needs LEA_GDRIVE_CLIENT_ID and LEA_GDRIVE_CLIENT_SECRET in .env: an OAuth client of type
// "Desktop app", from a Google Cloud project with the Google Drive API turned on. Prints Google's
// sign-in address (sign in as the LEA mailbox account), then writes LEA_GDRIVE_REFRESH_TOKEN into
// .env and creates My Drive/LEA/incoming and My Drive/LEA/outgoing, which also proves the token
// works. The token is never printed. Access asked for: drive.file, i.e. only the folders and files
// this backend creates, nothing else in that Drive.

import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { GoogleDriveFileStore } from '../../src/services/lea/googleDriveStore';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ENV_FILE = path.resolve(process.cwd(), '.env');
const WAIT_MS = 5 * 60_000;

function fail(message: string): never {
  console.error(`lea:drive-signin: ${message}`);
  process.exit(1);
}

const clientId = process.env.LEA_GDRIVE_CLIENT_ID?.trim() ?? '';
const clientSecret = process.env.LEA_GDRIVE_CLIENT_SECRET?.trim() ?? '';
if (!clientId || !clientSecret) fail('set LEA_GDRIVE_CLIENT_ID and LEA_GDRIVE_CLIENT_SECRET in .env first (an OAuth client of type "Desktop app")');
if (!fs.existsSync(ENV_FILE)) fail(`no .env in ${process.cwd()}: run this from the LEA-backend folder`);

const base64url = (b: Buffer) => b.toString('base64url');
// PKCE: the code Google returns is useless without this verifier
const verifier = base64url(crypto.randomBytes(48));
const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
const state = base64url(crypto.randomBytes(16));
let redirectUri = '';

/** Sets KEY=value in .env, replacing an existing line */
function writeEnv(key: string, value: string): void {
  const text = fs.readFileSync(ENV_FILE, 'utf8');
  const line = `${key}=${value}`;
  const existing = new RegExp(`^${key}=.*$`, 'm');
  fs.writeFileSync(ENV_FILE, existing.test(text) ? text.replace(existing, () => line) : `${text.replace(/\s*$/, '')}\n${line}\n`);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname !== '/') return void res.writeHead(404).end();
  if (url.searchParams.get('state') !== state) return void res.writeHead(400).end('This sign-in is not the one the script started. Run it again.');
  const code = url.searchParams.get('code');
  if (!code) {
    res.end('Sign-in did not finish. You can close this tab.');
    return finish(`Google returned: ${url.searchParams.get('error') ?? 'no code'}`);
  }
  void (async () => {
    try {
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      });
      const body = (await tokenRes.json().catch(() => ({}))) as { refresh_token?: string; error?: string };
      if (!tokenRes.ok || !body.refresh_token) throw new Error(`Google did not return a refresh token (${tokenRes.status}${body.error ? ` ${body.error}` : ''})`);
      writeEnv('LEA_GDRIVE_REFRESH_TOKEN', body.refresh_token);
      const folders = await new GoogleDriveFileStore({
        clientId,
        clientSecret,
        refreshToken: body.refresh_token,
        topFolder: process.env.LEA_GDRIVE_FOLDER?.trim() || 'LEA',
      }).prepare();
      console.log(`Folders ready: ${folders.join(', ')}`);
      res.end('Signed in. The token was saved in .env and the LEA folders were created. You can close this tab.');
      finish(null);
    } catch (err) {
      res.end('Sign-in failed: see the terminal.');
      finish(err instanceof Error ? err.message : String(err));
    }
  })();
});

const timer = setTimeout(() => finish(`no sign-in within ${WAIT_MS / 60_000} minutes`), WAIT_MS);

function finish(problem: string | null): void {
  clearTimeout(timer);
  server.close();
  if (problem) fail(problem);
  console.log('Saved LEA_GDRIVE_REFRESH_TOKEN in .env. Set LEA_FILE_STORAGE=gdrive and restart the backend.');
  process.exit(0);
}

server.listen(0, '127.0.0.1', () => {
  redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  const mailbox = process.env.LEA_IMAP_USER?.trim();
  if (mailbox) params.set('login_hint', mailbox);
  console.log(`Open this address in a browser and sign in as ${mailbox || 'the LEA mailbox account'}:\n`);
  console.log(`https://accounts.google.com/o/oauth2/v2/auth?${params}\n`);
  console.log(`Waiting for Google (up to ${WAIT_MS / 60_000} minutes)...`);
});
