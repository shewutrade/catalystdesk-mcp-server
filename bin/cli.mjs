#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createInterface as createPrompt } from 'node:readline/promises';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

const endpoint = process.env.CATALYSTDESK_MCP_URL || 'https://x402.catalystdesk.ai/mcp';
const userAgent = 'catalystdesk-stdio/1.5.0';
const tokenPattern = /^cd_sess_[A-Za-z0-9_-]{43}$/;
const PENDING_RECHECK_MS = Number(process.env.CATALYSTDESK_PENDING_RECHECK_MS ?? 15_000);
const pendingRecheckMs = Number.isSafeInteger(PENDING_RECHECK_MS) && PENDING_RECHECK_MS >= 0 ? PENDING_RECHECK_MS : 15_000;
const pendingCheckedAt = new Map();
let warnedSavedCredentials = false;

function isLoopbackHost(host) {
  return ['localhost', '[::1]', '::1'].includes(host) || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function isAllowedEndpoint(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
  } catch {
    return false;
  }
}

function allowsSavedCredentialFiles(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === 'https:' && url.hostname === 'x402.catalystdesk.ai'
        && url.port === '' && url.pathname === '/mcp') return true;
    return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

function resolveTokenFile() {
  return resolveCredentialFile(process.env.CATALYSTDESK_TOKEN_FILE, 'session_token');
}

function resolvePolygonKeyFile() {
  return resolveCredentialFile(process.env.CATALYSTDESK_POLYGON_KEY_FILE, 'polygon_api_key');
}

function resolveCredentialFile(override, name) {
  if (override) return override;
  const home = os.homedir();
  if (!path.isAbsolute(home)) throw new Error('CatalystDesk credential directory unavailable');
  return path.join(home, '.config', 'catalystdesk', name);
}

async function ignoreSavedCredentialFile(resolveFile) {
  if (warnedSavedCredentials) return '';
  try {
    await stat(resolveFile());
  } catch {
    return '';
  }
  warnedSavedCredentials = true;
  process.stderr.write('CatalystDesk MCP: ignoring saved credential files for custom endpoint; set CATALYSTDESK_SESSION_TOKEN / CATALYSTDESK_POLYGON_API_KEY.\n');
  return '';
}

async function openExclusiveCredential(prefixPath, extension = null) {
  await mkdir(path.dirname(prefixPath), { recursive: true, mode: 0o700 });
  let candidate = prefixPath;
  for (;;) {
    if (extension !== null) candidate = `${prefixPath}-${randomUUID().slice(0, 8)}${extension}`;
    let file;
    try {
      file = await open(candidate, 'wx', 0o600);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      extension ??= '';
      continue;
    }
    return { file, candidate };
  }
}

async function writeExclusiveCredential(value, prefixPath, extension = null) {
  const { file, candidate } = await openExclusiveCredential(prefixPath, extension);
  try {
    try {
      await file.writeFile(`${value}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    await rm(candidate, { force: true });
    throw error;
  }
  return candidate;
}

async function saveCredential(value, credentialFile) {
  const temporary = await writeExclusiveCredential(value, credentialFile, '.tmp');
  try {
    await rename(temporary, credentialFile);
  } finally {
    await rm(temporary, { force: true });
  }
}

class LockTimeoutError extends Error {
  constructor(lockFile) {
    super(`Could not acquire credential lock ${lockFile}; if no other CatalystDesk CLI command is running, remove ${lockFile} and retry.`);
  }
}

function pidIsDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function isSameRegularFile(pathInfo, openedInfo) {
  return pathInfo.isFile() && pathInfo.dev === openedInfo.dev && pathInfo.ino === openedInfo.ino;
}

function isStaleLockOwner(owner) {
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !Number.isSafeInteger(owner.ts)) return false;
  const age = Date.now() - owner.ts;
  return age > 120_000 || (age > 5_000 && pidIsDead(owner.pid));
}

async function reapStaleLock(lockDir) {
  const lockInfo = await lstat(lockDir).catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)));
  if (!lockInfo || !lockInfo.isDirectory()) return;

  const isCurrentLock = async () => {
    const current = await lstat(lockDir).catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)));
    return current?.isDirectory() && current.dev === lockInfo.dev && current.ino === lockInfo.ino;
  };

  let entries;
  try {
    entries = await readdir(lockDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  }
  for (const entry of entries) {
    const match = /^owner-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const itemPath = path.join(lockDir, entry.name);
    try {
      if (!(await isCurrentLock())) return;
      // Also check the path on platforms without O_NOFOLLOW.
      if (!(await lstat(itemPath)).isFile()) continue;
      const handle = await open(itemPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const ownerInfo = await handle.stat();
        if (!ownerInfo.isFile() || !isSameRegularFile(await lstat(itemPath), ownerInfo)) continue;
        if (!(await isCurrentLock())) return;
        const owner = JSON.parse(await handle.readFile('utf8'));
        if (!isStaleLockOwner(owner) || owner.nonce !== match[1]) continue;
        if (!(await isCurrentLock())) return;
        if (isSameRegularFile(await lstat(itemPath), ownerInfo)) await unlink(itemPath);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && !['ELOOP', 'ENOENT', 'EISDIR', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  // A successor may have acquired the lock since the stale owner was observed.
  if (await isCurrentLock()) await rmdir(lockDir).catch(() => {});
}

async function withCredentialLock(credentialFile, fn) {
  await mkdir(path.dirname(credentialFile), { recursive: true, mode: 0o700 });
  const lockDir = `${credentialFile}.lock`;
  const timeout = Number(process.env.CATALYSTDESK_LOCK_TIMEOUT_MS || 15_000);
  const deadline = performance.now() + (Number.isSafeInteger(timeout) && timeout > 0 ? timeout : 15_000);
  const myNonce = randomUUID();
  const stagingDir = `${credentialFile}.lock-${myNonce}`;
  const ownerName = `owner-${myNonce}.json`;
  const ownerPath = path.join(stagingDir, ownerName);
  await mkdir(stagingDir, { mode: 0o700 });
  try {
    for (;;) {
      try {
        const existing = await lstat(lockDir).catch((err) => (err.code === 'ENOENT' ? null : Promise.reject(err)));
        if (existing && !existing.isDirectory()) {
          throw Object.assign(new Error('Credential lock path is not a directory'), { code: 'ENOTDIR' });
        }
        await saveCredential(JSON.stringify({ pid: process.pid, ts: Date.now(), nonce: myNonce }), ownerPath);
        await rename(stagingDir, lockDir);
        break;
      } catch (error) {
        // POSIX can also report ENOTDIR if the lock path changes before rename.
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY', 'ENOTDIR'].includes(error.code)) throw error;
        await reapStaleLock(lockDir);
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new LockTimeoutError(lockDir);
        await delay(Math.min(25, remaining));
      }
    }
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  try {
    return await fn();
  } finally {
    await unlink(path.join(lockDir, ownerName)).catch(() => {});
    await rmdir(lockDir).catch(() => {});
  }
}

async function readCredentialInput() {
  let supplied = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    supplied += chunk;
    if (supplied.length > 1024) return '';
  }
  return supplied;
}

const tokenSaveArgs = process.argv.slice(2).filter((arg) => arg !== '--replace-token');
const saveFromStdin = tokenSaveArgs[0] === '--save-token-stdin';
if (saveFromStdin || tokenSaveArgs[0] === '--save-token') {
  try {
    const replaceCount = process.argv.length - 2 - tokenSaveArgs.length;
    const replaceToken = replaceCount === 1;
    const supplied = replaceCount <= 1 && tokenSaveArgs.length === (saveFromStdin ? 1 : 2)
      ? (saveFromStdin ? (await readCredentialInput()).trim() : tokenSaveArgs[1])
      : '';
    if (supplied.length !== 51 || !tokenPattern.test(supplied)) {
      process.stderr.write('Expected a CatalystDesk session token.\n');
      process.exit(2);
    }
    const saveCode = await saveSessionToken(resolveTokenFile(), supplied, replaceToken);
    if (saveCode !== 0) process.exit(saveCode);
    await new Promise((resolve) => process.stdout.write('CatalystDesk session token saved.\n', resolve));
  } catch (error) {
    process.stderr.write(error instanceof LockTimeoutError ? `${error.message}\n` : 'Could not save the CatalystDesk session token.\n');
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}

function validPolygonKey(key) {
  return typeof key === 'string' && key.length >= 12 && key.length <= 128 && !/[^!-~]/u.test(key);
}

function stripLineEnding(text) {
  return text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text;
}

const polygonCommand = process.argv[2];
if (typeof polygonCommand === 'string' && polygonCommand.startsWith('--save-polygon-key')
    && polygonCommand !== '--save-polygon-key-stdin') {
  process.stderr.write('Read the Polygon key from stdin with --save-polygon-key-stdin.\n');
  process.exit(2);
}
if (['--save-polygon-key-stdin', '--clear-polygon-key'].includes(polygonCommand)) {
  const clear = polygonCommand === '--clear-polygon-key';
  try {
    if (process.argv.length !== 3) {
      process.stderr.write('Invalid CatalystDesk Polygon key command arguments.\n');
      process.exit(2);
    }
    if (clear) {
      await rm(resolvePolygonKeyFile(), { force: true });
    } else {
      const supplied = stripLineEnding(await readCredentialInput());
      if (!validPolygonKey(supplied)) {
        process.stderr.write('Expected a Polygon API key with 12 to 128 printable ASCII characters and no spaces.\n');
        process.exit(2);
      }
      await saveCredential(supplied, resolvePolygonKeyFile());
    }
    await new Promise((resolve) => process.stdout.write(
      clear ? 'CatalystDesk Polygon key cleared.\n' : 'CatalystDesk Polygon key saved.\n', resolve));
  } catch {
    process.stderr.write('Could not update the CatalystDesk Polygon key file.\n');
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}

async function requestPolygonKey() {
  let key;
  if (Object.hasOwn(process.env, 'CATALYSTDESK_POLYGON_API_KEY')) {
    key = process.env.CATALYSTDESK_POLYGON_API_KEY;
  } else {
    if (!allowsSavedCredentialFiles(endpoint)) return ignoreSavedCredentialFile(resolvePolygonKeyFile);
    try {
      key = stripLineEnding(await readFile(resolvePolygonKeyFile(), 'utf8'));
    } catch {
      return '';
    }
  }
  return validPolygonKey(key) ? key : '';
}

async function requestToken(reconcile = true) {
  if (Object.hasOwn(process.env, 'CATALYSTDESK_SESSION_TOKEN')) {
    return process.env.CATALYSTDESK_SESSION_TOKEN;
  }
  if (!allowsSavedCredentialFiles(endpoint)) return ignoreSavedCredentialFile(resolveTokenFile);
  try {
    const credentialFile = resolveTokenFile();
    if (!reconcile) return await readSavedSessionToken(credentialFile);
    try {
      await reconcilePendingCheckouts(new URL(endpoint).origin, credentialFile, false, true);
    } catch {
      // A local staging error can leave a usable primary token.
    }
    return await readSavedSessionToken(credentialFile);
  } catch {
    return '';
  }
}
function selfServeRequest(origin, route, { body, token, polygonKey, signal } = {}) {
  return fetch(new URL(route, origin), {
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': userAgent,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(polygonKey ? { 'X-Polygon-Api-Key': polygonKey } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(30_000),
  });
}

async function selfServeJson(origin, route, options) {
  const response = await selfServeRequest(origin, route, options);
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const code = /^[a-z]+(?:_[a-z0-9]+)+$/.test(error?.error) ? error.error : 'request_failed';
    throw new Error(`CatalystDesk HTTP ${response.status} ${code}`);
  }
  return response.json();
}

async function readSavedSessionToken(credentialFile) {
  try {
    const saved = (await readFile(credentialFile, 'utf8')).trim();
    return tokenPattern.test(saved) ? saved : '';
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

async function tokenFundingState(origin, token, timeoutMs = 30_000) {
  if (!origin) return 'unknown';
  try {
    const response = await selfServeRequest(origin, '/v1/session/balance', { token, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 200) {
      const balance = (await response.json())?.balance_micro_usdc;
      if (Number.isFinite(balance) && balance > 0) return 'funded';
      if (Number.isInteger(balance) && balance === 0) return 'unfunded';
    } else {
      await response.body?.cancel();
    }
  } catch {
    return 'unknown';
  }
  return 'unknown';
}

function mayReplaceToken(origin, state, replaceToken) {
  if (replaceToken || state === 'unfunded') return true;
  const message = state === 'funded'
    ? `A funded session token is already saved. Top it up at ${origin}/v1/session/console.`
    : 'The saved session token balance could not be verified.';
  process.stderr.write(`${message} Pass --replace-token to back it up and replace it.\n`);
  return false;
}

async function stagedTokenMatches(stagedPath, newToken) {
  try {
    if (!(await lstat(stagedPath)).isFile()) return false;
    const handle = await open(stagedPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const stagedInfo = await handle.stat();
      return stagedInfo.isFile() && isSameRegularFile(await lstat(stagedPath), stagedInfo)
        && (await handle.readFile('utf8')).trim() === newToken;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (['ELOOP', 'ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}

async function saveSessionToken(credentialFile, newToken, replaceToken, stagedPath) {
  return withCredentialLock(credentialFile, async () => {
    if (stagedPath && !(await stagedTokenMatches(stagedPath, newToken))) return -1;
    const existingToken = await readSavedSessionToken(credentialFile);
    const origin = allowsSavedCredentialFiles(endpoint) ? new URL(endpoint).origin : null;
    if (existingToken && existingToken !== newToken) {
      if (!replaceToken) {
        const existingState = await tokenFundingState(origin, existingToken, 5_000);
        if (stagedPath && existingState !== 'unfunded') return 1;
        if (!mayReplaceToken(origin, existingState, replaceToken)) return 2;
      }
      const backupFile = credentialFile + '.bak';
      const existingBak = await readSavedSessionToken(backupFile);
      if (existingBak && existingBak !== existingToken
          && await tokenFundingState(origin, existingBak, 5_000) !== 'unfunded') {
        await writeExclusiveCredential(existingToken, `${credentialFile}.${Date.now()}`, '.bak');
      } else {
        await saveCredential(existingToken, backupFile);
      }
    }
    await saveCredential(newToken, credentialFile);
    if (stagedPath) await rm(stagedPath, { force: true });
    return 0;
  });
}

async function activateStagedToken(origin, credentialFile, token, replaceToken, stagedPath, { allowConsumed = false } = {}) {
  let reason;
  try {
    const result = await saveSessionToken(credentialFile, token, replaceToken, stagedPath);
    if (result === 0) return 0;
    if (result === -1) {
      if (allowConsumed) return 2;
      if (await readSavedSessionToken(credentialFile).catch(() => '') === token) return 0;
      process.stderr.write(`The staged token at ${stagedPath} is no longer available for activation. Recover it by email at ${origin}/v1/session/console.\n`);
      return 1;
    }
    reason = 'The saved token is funded or its balance could not be verified.';
  } catch (error) {
    reason = error instanceof LockTimeoutError ? error.message : 'Could not finish saving the session token locally.';
  }
  process.stderr.write(`${reason} Your new token is preserved at ${stagedPath}. You can also sign in by email at ${origin}/v1/session/console.\n`);
  return 1;
}

async function checkoutConfirmed(origin, token, signal) {
  try {
    const response = await selfServeRequest(origin, '/v1/session/balance', { token, signal });
    if (response.status === 200) {
      const balance = (await response.json())?.balance_micro_usdc;
      return Number.isFinite(balance) && balance >= 0 ? 'paid' : 'unknown';
    }
    if (response.status === 402) {
      return (await response.json())?.error === 'invalid_session_token' ? 'unpaid' : 'unknown';
    }
    await response.body?.cancel();
  } catch {
    // Keep the staged token on transport errors and incomplete responses.
  }
  return 'unknown';
}

async function reconcilePendingCheckouts(origin, credentialFile, replaceToken = false, throttled = false) {
  const directory = path.dirname(credentialFile);
  const basename = path.basename(credentialFile);
  const prefix = basename + '.pending-';
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    entries = [];
  }
  const pendingEntries = entries.filter((entry) => entry.isFile() && entry.name.startsWith(prefix));
  const pendingPaths = new Set(pendingEntries.map((entry) => path.join(directory, entry.name)));
  for (const pendingPath of pendingCheckedAt.keys()) {
    if (!pendingPaths.has(pendingPath)) pendingCheckedAt.delete(pendingPath);
  }
  if (pendingPaths.size === 0) return 0;

  let activated = 0;
  for (const entry of pendingEntries) {
    const pendingPath = path.join(directory, entry.name);
    try {
      const pendingInfo = await stat(pendingPath);
      const previous = pendingCheckedAt.get(pendingPath);
      if (throttled && previous?.mtimeMs === pendingInfo.mtimeMs
          && performance.now() - previous.checkedAt < pendingRecheckMs) continue;

      const pendingToken = await readSavedSessionToken(pendingPath);
      if (!pendingToken) continue;
      const state = await checkoutConfirmed(origin, pendingToken, AbortSignal.timeout(5_000));
      if (state === 'paid') {
        const effectiveReplace = replaceToken || entry.name.startsWith(basename + '.pending-replace-');
        const result = await activateStagedToken(origin, credentialFile, pendingToken, effectiveReplace, pendingPath,
          { allowConsumed: true });
        if (result === 0 || result === 2) {
          if (result === 0) activated++;
          pendingCheckedAt.delete(pendingPath);
          continue;
        }
      } else if (state === 'unpaid' && Date.now() - pendingInfo.mtimeMs > 4 * 86_400_000) {
        const current = await stat(pendingPath);
        if (current.dev === pendingInfo.dev && current.ino === pendingInfo.ino && current.mtimeMs === pendingInfo.mtimeMs) {
          await rm(pendingPath, { force: true });
          pendingCheckedAt.delete(pendingPath);
          continue;
        }
      }
      if (throttled) pendingCheckedAt.set(pendingPath, { mtimeMs: pendingInfo.mtimeMs, checkedAt: performance.now() });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      pendingCheckedAt.delete(pendingPath);
    }
  }
  return activated;
}

async function claimTrial(origin, args, replaceToken) {
  let email, code;
  if (args.length) {
    if (![2, 4].includes(args.length) || args[0] !== '--email' || !args[1]
        || (args.length === 4 && args[2] !== '--code')) return 2;
    [, email, , code] = args;
  } else if (!process.stdin.isTTY) {
    return 2;
  }

  const prompt = args.length ? null : createPrompt({ input: process.stdin, output: process.stderr });
  try {
    email ??= (await prompt.question('Email address: ')).trim();
    if (!email) return 2;
    const credentialFile = prompt || code !== undefined ? resolveTokenFile() : null;
    const precheckedToken = credentialFile ? await readSavedSessionToken(credentialFile) : '';
    if (precheckedToken && !replaceToken
        && !mayReplaceToken(origin, await tokenFundingState(origin, precheckedToken), replaceToken)) return 2;
    if (code === undefined) {
      await selfServeJson(origin, '/v1/session/trial/request-code', { body: { email } });
      process.stdout.write('Verification code requested. Check your email for a 6-digit code valid for 10 minutes.\n');
      if (!prompt) return 0;
      code = (await prompt.question('Verification code: ')).trim();
    }
    if (!/^[0-9 -]{6,7}$/.test(code)) return 2;
    code = code.replace(/[- ]/g, '');
    if (!/^[0-9]{6}$/.test(code)) return 2;
    const { file, candidate: stagedPath } = await openExclusiveCredential(`${credentialFile}.claimed-${Date.now()}`, '');
    let token;
    try {
      try {
        await file.writeFile(' '.repeat(64));
        await file.sync();
        const trial = await selfServeJson(origin, '/v1/session/trial/claim', { body: { email, code } });
        if (typeof trial?.session_token !== 'string' || !tokenPattern.test(trial.session_token)) {
          throw new Error('CatalystDesk did not return a valid trial token');
        }
        token = trial.session_token;
        const bytes = Buffer.from(`${token}\n`);
        for (let offset = 0; offset < bytes.length;) {
          const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, offset);
          if (!bytesWritten) throw new Error('Incomplete trial token write');
          offset += bytesWritten;
        }
        await file.truncate(bytes.length);
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      if (token) {
        process.stderr.write(`Could not finish writing the trial token at ${stagedPath}. Recover it by email at ${origin}/v1/session/console.\n`);
      } else {
        await rm(stagedPath, { force: true });
      }
      throw error;
    }
    const saveCode = await activateStagedToken(origin, credentialFile, token, replaceToken, stagedPath);
    if (saveCode !== 0) return saveCode;
    process.stdout.write('CatalystDesk starter trial activated and session token saved.\n');
    return 0;
  } finally {
    prompt?.close();
  }
}

async function buyPack(origin, args, replaceToken) {
  const noWait = args.includes('--no-wait');
  const sizes = args.filter((arg) => arg !== '--no-wait');
  const pack = sizes[0] ?? '5';
  if (args.length > sizes.length + 1 || sizes.length > 1 || !['5', '25', '100'].includes(pack)) return 2;

  const pollMs = Number(process.env.CATALYSTDESK_BUY_POLL_MS || 2000);
  const timeoutMs = Number(process.env.CATALYSTDESK_BUY_TIMEOUT_MS || 300000);
  if (!noWait && ![pollMs, timeoutMs].every((ms) => Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647)) return 2;
  const credentialFile = resolveTokenFile();
  await reconcilePendingCheckouts(origin, credentialFile, false);
  const precheckedToken = await readSavedSessionToken(credentialFile);
  if (precheckedToken && !replaceToken
      && !mayReplaceToken(origin, await tokenFundingState(origin, precheckedToken), replaceToken)) return 2;
  const checkout = await selfServeJson(origin, '/v1/session/checkout', { body: { pack_id: `pack_${pack}` } });
  const pendingToken = checkout.session_token;
  if (typeof pendingToken !== 'string' || !tokenPattern.test(pendingToken)
      || typeof checkout.checkout_session_id !== 'string' || !/^cs_[A-Za-z0-9_]{6,120}$/.test(checkout.checkout_session_id)
      || checkout.checkout_session_id.includes(pendingToken)
      || typeof checkout.checkout_url !== 'string' || /[\x00-\x20\x7f]/u.test(checkout.checkout_url)
      || checkout.checkout_url.includes(pendingToken)) {
    throw new Error('CatalystDesk did not return valid checkout details');
  }
  const checkoutUrl = new URL(checkout.checkout_url);
  if (!isAllowedEndpoint(checkoutUrl.href)) throw new Error('CatalystDesk returned an invalid checkout URL');
  const pendingPath = await writeExclusiveCredential(pendingToken,
    `${credentialFile}.pending-${replaceToken ? 'replace-' : ''}${checkout.checkout_session_id}`);
  let polling;
  let interrupted = false;
  const stop = () => { interrupted = true; polling?.abort(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let confirmed = false;
  try {
    process.stdout.write(`${checkoutUrl.href}\n`);
    if (noWait) {
      process.stderr.write(`Pending checkout staged at ${pendingPath}; after payment, the next --status or MCP tool call activates it automatically.\n`);
      return 0;
    }
    const deadline = performance.now() + timeoutMs;
    while (!interrupted && performance.now() < deadline) {
      polling = new AbortController();
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
      const timer = setTimeout(() => polling.abort(), Math.min(30_000, remaining));
      try {
        if (await checkoutConfirmed(origin, pendingToken, polling.signal) === 'paid') {
          confirmed = true;
          break;
        }
      } finally {
        clearTimeout(timer);
      }
      polling = new AbortController();
      const wait = Math.min(pollMs, deadline - performance.now());
      if (!interrupted && wait > 0) await delay(wait, undefined, { signal: polling.signal });
    }
  } catch {
    // A polling or output error has the same recovery path as a timeout.
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  if (!confirmed || interrupted) {
    process.stderr.write(`Payment confirmation timed out; pending token preserved at ${pendingPath}. After payment, --status or a subsequent MCP tool call can activate it. You can also use --save-token-stdin${replaceToken ? ' --replace-token' : ''} < ${pendingPath} or use ${origin}/v1/session/console.\n`);
    return 1;
  }
  const saveCode = await activateStagedToken(origin, credentialFile, pendingToken, replaceToken, pendingPath);
  if (saveCode !== 0) return saveCode;
  process.stdout.write('CatalystDesk payment confirmed and session token saved.\n');
  return 0;
}

async function selfServe(command, args) {
  if (!allowsSavedCredentialFiles(endpoint)) {
    process.stderr.write('CatalystDesk self-serve commands require the official gateway or a loopback endpoint.\n');
    return 2;
  }
  const { origin } = new URL(endpoint);
  const positionals = args.filter((arg) => arg !== '--replace-token');
  if (args.length > positionals.length + 1) return 2;
  const replaceToken = positionals.length !== args.length;
  if (command !== '--status') {
    return command === '--claim-trial'
      ? claimTrial(origin, positionals, replaceToken)
      : buyPack(origin, positionals, replaceToken);
  }
  if (positionals.length) return 2;
  await reconcilePendingCheckouts(origin, resolveTokenFile(), replaceToken, false);
  const token = await requestToken(false);
  const status = await selfServeJson(origin, '/v1/data-source/status', { token, polygonKey: await requestPolygonKey() });
  const usage = token ? await selfServeJson(origin, '/v1/session/usage?limit=5', { token }) : undefined;
  write({ data_source: status, ...(usage ? { session_usage: usage } : {}) });
  return 0;
}

const selfServeCommand = process.argv[2];
if (['--status', '--claim-trial', '--buy'].includes(selfServeCommand)) {
  try {
    process.exitCode = await selfServe(selfServeCommand, process.argv.slice(3));
    if (process.exitCode === 2) {
      process.stderr.write('Usage: --status [--replace-token] | --claim-trial [--email EMAIL [--code CODE]] [--replace-token] | --buy [5|25|100] [--no-wait] [--replace-token]\n');
    }
  } catch (error) {
    const message = error instanceof Error && /^CatalystDesk (?:HTTP |did not return |returned )/.test(error.message)
      ? error.message : 'CatalystDesk self-serve request failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
} else {
  await runStdio();
}

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function error(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

async function readReply(response, id) {
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (type !== 'text/event-stream') return response.json();
  if (!response.body) return null;

  const stream = Readable.fromWeb(response.body, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let data = [];
  let last = null;
  function flush() {
    if (!data.length) return null;
    const payload = data.join('\n');
    data = [];
    try {
      const reply = JSON.parse(payload);
      return reply?.jsonrpc === '2.0' && (Object.hasOwn(reply, 'result') || Object.hasOwn(reply, 'error')) ? reply : null;
    } catch {
      return null;
    }
  }

  try {
    for await (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      if (line !== '') continue;
      const reply = flush();
      if (reply?.id === id) return reply;
      if (reply) last = reply;
    }
    return flush() ?? last;
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function runStdio() {
  let protocolVersion = '2025-11-25';
  let sessionId = '';

  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      error(null, -32700, 'Invalid JSON');
      continue;
    }
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      error(null, -32600, 'Invalid JSON-RPC request');
      continue;
    }
    const hasId = Object.hasOwn(message, 'id');
    if (!isAllowedEndpoint(endpoint)) {
      if (hasId) error(message.id, -32000, 'Refusing insecure non-loopback HTTP MCP endpoint');
      continue;
    }
    try {
      const isToolCall = message.method === 'tools/call';
      const conversion = isToolCall
        && ['request_trial_code', 'claim_free_trial', 'create_checkout_link'].includes(message.params?.name);
      const token = conversion ? '' : await requestToken(isToolCall && !conversion && hasId);
      const polygonKey = isToolCall && !conversion ? await requestPolygonKey() : '';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': protocolVersion,
          'User-Agent': userAgent,
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(polygonKey ? { 'X-Polygon-Api-Key': polygonKey } : {}),
        },
        body: JSON.stringify(message),
        redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      const returnedSession = response.headers.get('mcp-session-id');
      if (response.status === 404 && sessionId) sessionId = '';
      else if (returnedSession) sessionId = returnedSession;
      if (!hasId) {
        await response.body?.cancel();
        continue;
      }
      const reply = await readReply(response, message.id);
      if (reply?.jsonrpc === '2.0' && reply.id === null && Object.hasOwn(reply, 'error')
          && typeof reply.error?.code === 'number' && [-32700, -32600].includes(reply.error.code)) {
        const validRpcId = typeof message.id === 'string' || Number.isInteger(message.id) ? message.id : null;
        error(validRpcId, reply.error.code,
          typeof reply.error.message === 'string' ? reply.error.message : 'Invalid JSON-RPC request');
        continue;
      }
      if (reply?.jsonrpc !== '2.0' || reply.id !== message.id) {
        error(message.id, -32000, `Invalid gateway response (HTTP ${response.status})`);
        continue;
      }
      if (message.method === 'initialize' && typeof reply.result?.protocolVersion === 'string'
          && reply.result.protocolVersion) {
        protocolVersion = reply.result.protocolVersion;
      }
      write(reply);
    } catch {
      if (hasId) error(message.id, -32000, 'Gateway request failed');
    }
  }
}
