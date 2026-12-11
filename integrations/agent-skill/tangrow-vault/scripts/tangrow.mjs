#!/usr/bin/env node
// tangrow-vault: the only way the tangrow-vault skill writes into a Tangrow vault.
// Every command here is on the whitelist in docs/AGENT-SKILL.md section 6: it can create
// notes and append task lines, and it cannot move, rename, delete or rewrite anything.
// Node 18.3+ with no dependencies. Output is one JSON object on stdout.
//
// Copyright (C) 2026 Tangrow contributors. GPL-3.0-or-later.

import { createHash } from 'node:crypto';
import { promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const VERSION = '0.1.0';
const PLUGIN_ID = 'tangrow';
// Fixed namespace so that the same --id always derives the same task marker.
const UUID_NAMESPACE = 'c0369bf4-79d2-45ac-a12c-3b5aef669c6b';
const MAX_SCAN_BYTES = 512 * 1024;
// Status values as Tangrow's reports read them (src/report-metrics.ts normalizeReportStatus).
const STATUS_VALUES = {
  open: ['active', 'open', 'todo', 'to-do', 'doing', 'in-progress', 'in progress', 'pending'],
  done: ['completed', 'complete', 'done'],
  archived: ['archived', 'archive']
};
function normalizeStatus(value) {
  if (typeof value !== 'string') return 'unknown';
  const status = value.trim().toLowerCase();
  return Object.keys(STATUS_VALUES).find((name) => STATUS_VALUES[name].includes(status)) ?? 'unknown';
}
const explicitStatus = (fields) => [fields.tangrow_status, fields.status].find((value) => value !== undefined && value !== null && value !== '');
const MAX_TEXT = 100_000;

const DEFAULTS = Object.freeze({
  language: 'zh-CN',
  supportFolder: '99-Tangrow',
  inboxFolder: '00-Inbox',
  projectFolder: '20-Project',
  areaFolder: '30-Area',
  resourcesFolder: '40-Resources',
  archiveFolder: '90-Archive',
  journalFolder: '10-Life(Meta)/13-Journal',
  cardFolder: '50-Zettel',
  taskOverviewPath: '10-Life(Meta)/12-Tasks.md'
});
const FOLDER_KEYS = ['supportFolder', 'inboxFolder', 'projectFolder', 'areaFolder', 'resourcesFolder', 'archiveFolder', 'journalFolder', 'cardFolder'];

class Failure extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

// ---------- validation shared with the plugin (src/model.ts, src/task-tools.ts) ----------

export function safeFolder(value) {
  const folder = String(value).trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!folder || folder.startsWith('/') || /[\u0000-\u001f:*?"<>|]/.test(folder) || folder.split('/').some((part) => !part || part.startsWith('.'))) {
    throw new Failure('invalid', `Not a relative vault folder: ${value}`);
  }
  return folder;
}

function safeNotePath(value) {
  const file = safeFolder(value);
  if (!/\.md$/i.test(file)) throw new Failure('invalid', `Not a Markdown path: ${value}`);
  return file;
}

export function safeTitle(value) {
  const title = String(value).trim().replace(/\.md$/i, '');
  if (!title || title.startsWith('.') || title.length > 140 || /[\u0000-\u001f/\\:*?"<>|#[\]^]/.test(title) || /[. ]$/.test(title)) {
    throw new Failure('invalid', 'Use a title of 1-140 characters without path or link punctuation.');
  }
  return title;
}

function taskText(value) {
  const text = String(value).replace(/\s*\r?\n\s*/g, ' ').trim();
  if (!text || text.length > 240) throw new Failure('invalid', 'Use a task of 1-240 characters.');
  if (/<!--|-->/.test(text)) throw new Failure('invalid', 'A task cannot contain HTML comments.');
  return text;
}

function taskDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Failure('invalid', 'Use an ISO calendar date such as 2026-12-31.');
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new Failure('invalid', 'Use an ISO calendar date such as 2026-12-31.');
  return value;
}

function messageId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:#@-]{0,127}$/.test(value)) {
    throw new Failure('usage', 'Pass --id: the channel, chat and message id, such as tg-5531-88172 (letters, digits and . _ : # @ -).');
  }
  return value;
}

function viaName(value) {
  const via = String(value || 'agent').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(via)) throw new Failure('usage', 'TANGROW_VIA must be a short name such as openclaw or hermes.');
  return via;
}

const inFolder = (file, folder) => file.startsWith(`${folder}/`);
const within = (file, folder) => file === folder || inFolder(file, folder);
const key = (value) => String(value).trim().normalize('NFC').toLowerCase();

// ---------- time ----------

function timeZoneName(value) {
  const zone = value || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); }
  catch { throw new Failure('usage', `Unknown time zone: ${zone}`); }
  return zone;
}

function clock(env) {
  if (!env.TANGROW_NOW) return new Date();
  const date = new Date(env.TANGROW_NOW);
  if (!Number.isFinite(date.getTime())) throw new Failure('usage', 'TANGROW_NOW must be an ISO time.');
  return date;
}

/** Wall-clock parts in the user's time zone, plus the matching offset. */
export function zoned(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'long'
  }).formatToParts(date).map((part) => [part.type, part.value]));
  const seconds = Math.floor(date.getTime() / 1000) * 1000;
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  const offset = Math.round((wall - seconds) / 60000);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    day,
    weekday: parts.weekday,
    stamp: `${day} ${parts.hour}${parts.minute}${parts.second}`,
    iso: `${day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
  };
}

// ---------- ids ----------

export function uuidv5(name) {
  const hash = createHash('sha1').update(Buffer.from(UUID_NAMESPACE.replace(/-/g, ''), 'hex')).update(name, 'utf8').digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------- Markdown and properties ----------

/** Reads simple top-level `key: value` properties. Lists and nested values are skipped. */
export function frontmatter(content) {
  const lines = content.replace(/^﻿/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const fields = {};
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index];
    if (line.trim() === '---' || line.trim() === '...') return fields;
    const match = /^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!match) continue;
    // An empty value is an explicit clear (null), unless an indented block (a list) follows it.
    if (!match[2]) {
      if (!/^[ \t]+\S/.test(lines[index + 1] ?? '')) fields[match[1]] = null;
      continue;
    }
    let value = match[2];
    // A quoted value may be followed by a YAML comment: `status: "done" # finished`.
    if (value.startsWith('"')) {
      const quoted = /^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$/.exec(value);
      if (!quoted) continue;
      try { value = JSON.parse(quoted[1]); } catch { continue; }
    } else if (value.startsWith("'")) {
      const quoted = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value);
      if (!quoted) continue;
      value = quoted[1].replace(/''/g, "'");
    } else {
      value = value.replace(/\s+#.*$/, '');
      // Plain YAML scalars: null and booleans are not strings (quoted ones above stay strings).
      if (/^(?:null|Null|NULL|~)$/.test(value)) value = null;
      else if (/^(?:true|True|TRUE)$/.test(value)) value = true;
      else if (/^(?:false|False|FALSE)$/.test(value)) value = false;
    }
    fields[match[1]] = value;
  }
  return {};
}

function yamlValue(value) {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(value)) return value;
  if (/^[A-Za-z][A-Za-z0-9_.+-]*$/.test(value) && !/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(value)) return value;
  return JSON.stringify(value);
}

/** Same shape as the plugin's newNoteContent(): properties, a level-one title, then the body. */
function noteContent(title, body, fields) {
  const properties = Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([name, value]) => `${name}: ${yamlValue(String(value))}`).join('\n');
  const text = body.trim();
  return `---\n${properties}\n---\n\n# ${title}\n\n${text}${text ? '\n' : ''}`;
}

// Same tokens as Tangrow's parseTaskDisplay(): code, links and comments are matched first and stay literal.
const TASK_TOKENS = new RegExp([
  /(?<literal>`+[^`\n]+`+|[!\\]\[\[[^\]\n]+\]\]|\[[^\]\n]*\]\([^\n)]*\))/,
  /(?<link>\[\[[^\]\n]+\]\])/,
  /<!--[^\n]*?-->/,
  /(?<dateMarker>📅)\uFE0F?\s*(?<date>\d{4}-\d{2}-\d{2})(?![\p{L}\p{M}\p{N}_-])/u
].map((token) => token.source).join('|'), 'giu');

/** The due date a task line's text already carries, as Tangrow reads it; dates in code or links do not count. */
export function writtenDue(text) {
  let due;
  for (const { groups } of text.matchAll(TASK_TOKENS)) if (groups?.dateMarker && groups.date) due = groups.date;
  return due;
}

function appendTaskLine(content, line) {
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  if (!content) return `${line}${newline}`;
  return `${content}${content.endsWith('\n') ? '' : newline}${line}${newline}`;
}

// ---------- vault access ----------

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function emptyFolder(folder) {
  try {
    const stat = await fs.lstat(folder);
    return stat.isDirectory() && (await fs.readdir(folder)).length === 0;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

class Vault {
  constructor(root, real, configDir) {
    this.root = root;
    this.real = real;
    this.configDir = configDir;
    this.files = null;
  }

  static async open(value, configDir) {
    if (!value) throw new Failure('usage', 'Set TANGROW_VAULT (or pass --vault) to the vault folder.');
    const root = path.resolve(value);
    let real;
    try { real = await fs.realpath(root); }
    catch { throw new Failure('no_vault', `Vault folder not found: ${value}`); }
    if (!(await fs.stat(real)).isDirectory()) throw new Failure('no_vault', `Not a folder: ${value}`);
    return new Vault(root, real, configDir);
  }

  /** Absolute path for a vault-relative path; refuses anything that resolves outside the vault. */
  async abs(relative) {
    const target = path.resolve(this.real, ...relative.split('/'));
    if (target !== this.real && !target.startsWith(`${this.real}${path.sep}`)) throw new Failure('outside', `Path leaves the vault: ${relative}`);
    let probe = target;
    while (!(await exists(probe))) probe = path.dirname(probe);
    const real = await fs.realpath(probe);
    if (real !== this.real && !real.startsWith(`${this.real}${path.sep}`)) throw new Failure('outside', `Path leaves the vault through a link: ${relative}`);
    return target;
  }

  /** The vault-relative path a write to `relative` really lands on, after following links in the parts that exist. */
  async resolved(relative) {
    const target = await this.abs(relative);
    let probe = target;
    while (!(await exists(probe))) probe = path.dirname(probe);
    const real = path.join(await fs.realpath(probe), path.relative(probe, target));
    return path.relative(this.real, real).split(path.sep).join('/');
  }

  async read(relative) { return fs.readFile(await this.abs(relative), 'utf8'); }

  /** Every Markdown file outside hidden folders, with its size. Links are not followed. */
  async markdown() {
    if (this.files) return this.files;
    const files = [];
    const walk = async (folder, prefix) => {
      let entries;
      try { entries = await fs.readdir(folder, { withFileTypes: true }); }
      catch { return; }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) await walk(full, relative);
        else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          const stat = await fs.stat(full);
          files.push({ path: relative, size: stat.size, modified: stat.mtimeMs });
        }
      }
    };
    await walk(this.real, '');
    this.files = files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    return this.files;
  }

  /**
   * Shortest link text, as Obsidian writes it: the base name when unique, else the full path. `planned` are notes
   * about to be created in the same run, which would make a bare base name ambiguous as soon as they exist.
   */
  async linkText(relative, planned = []) {
    const withoutExtension = relative.replace(/\.md$/i, '');
    const base = withoutExtension.split('/').at(-1);
    const paths = [...(await this.markdown()).map((file) => file.path), ...planned];
    const same = new Set(paths.filter((file) => key(file.replace(/\.md$/i, '').split('/').at(-1)) === key(base)));
    return same.size === 1 ? base : withoutExtension;
  }
}

// ---------- settings ----------

/** Reads only the folder settings from Tangrow's data.json. Nothing else in that file is parsed or returned. */
export async function loadSettings(vault) {
  const warnings = [];
  const settings = { ...DEFAULTS };
  const file = `${vault.configDir}/plugins/${PLUGIN_ID}/data.json`;
  let stored;
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(vault.real, vault.configDir, 'plugins', PLUGIN_ID, 'data.json'), 'utf8'));
    stored = parsed && typeof parsed === 'object' ? parsed.settings : undefined;
    if (!stored || typeof stored !== 'object') warnings.push(`No settings in ${file}; using the default folders.`);
  } catch (error) {
    warnings.push(error.code === 'ENOENT'
      ? `Tangrow settings not found at ${file}; using the default folders. Install Tangrow or check TANGROW_CONFIG_DIR.`
      : `Could not read ${file}; using the default folders.`);
  }
  if (stored && typeof stored === 'object') {
    if (stored.language === 'en' || stored.language === 'zh-CN') settings.language = stored.language;
    for (const name of FOLDER_KEYS) {
      if (typeof stored[name] !== 'string') continue;
      try { settings[name] = safeFolder(stored[name]); }
      catch { warnings.push(`Ignored an invalid ${name}; using ${DEFAULTS[name]}.`); }
    }
    if (typeof stored.taskOverviewPath === 'string') {
      try { settings.taskOverviewPath = safeNotePath(stored.taskOverviewPath); }
      catch { warnings.push(`Ignored an invalid taskOverviewPath; using ${DEFAULTS.taskOverviewPath}.`); }
    }
  }
  return { settings, warnings };
}

/** Folders the skill may never write into or list from. */
function excluded(settings) {
  return (relative) => within(relative, settings.archiveFolder) || within(relative, settings.supportFolder);
}

/**
 * Refuses a write target inside the archive, the companion folder or a hidden folder, checked both
 * as written and after following links, so a linked folder cannot smuggle writes into them.
 */
async function assertWritable(vault, settings, relative, message) {
  const guarded = await protectedFolders(vault, settings);
  const real = await vault.resolved(relative);
  if (guarded(relative) || guarded(real) || real.split('/').some((part) => part.startsWith('.'))) throw new Failure('config_conflict', message);
  return relative;
}

/**
 * Like excluded(), but a protected folder that is itself a link protects where it points, too (one that points
 * outside the vault cannot hold anything inside it).
 */
async function protectedFolders(vault, settings) {
  const skip = excluded(settings);
  const real = (await Promise.all([settings.archiveFolder, settings.supportFolder].filter(Boolean)
    .map((folder) => vault.resolved(folder).catch(() => null)))).filter((folder) => folder !== null);
  return (relative) => skip(relative) || real.some((folder) => within(relative, folder));
}

function writableFolder(vault, settings, folder, name) {
  return assertWritable(vault, settings, folder, `The ${name} folder is inside the archive, companion or a hidden folder. Fix the folder settings in Tangrow.`);
}

// ---------- PARA entities (same rules as src/report-metrics.ts collectReportEntities) ----------

async function noteFields(vault, relative) {
  try { return frontmatter(await vault.read(relative)); }
  catch { return {}; }
}

/** The folder's own notes (same name as the folder, README, index, overview), in that order. */
function canonicalNotes(notes, folder) {
  const names = [folder.split('/').at(-1).toLowerCase(), 'readme', 'index', 'overview'];
  return notes.filter((note) => note.path.slice(0, note.path.lastIndexOf('/')) === folder && names.includes(note.path.slice(note.path.lastIndexOf('/') + 1, -3).toLowerCase()))
    .sort((left, right) => names.indexOf(left.path.slice(left.path.lastIndexOf('/') + 1, -3).toLowerCase())
      - names.indexOf(right.path.slice(right.path.lastIndexOf('/') + 1, -3).toLowerCase()) || (left.path < right.path ? -1 : 1));
}

async function entities(vault, settings, root, role) {
  const guarded = await protectedFolders(vault, settings);
  // Checked as written and where the path really is, so a linked archive or companion folder stays out.
  // Hidden folders (the config folder included) stay out even when a configured folder links into one.
  const hidden = (relative) => relative.split('/').some((part) => part.startsWith('.'));
  const skip = async (relative) => {
    const real = await vault.resolved(relative).catch(() => null);
    return real === null || guarded(relative) || guarded(real) || hidden(relative) || hidden(real);
  };
  if (await skip(root)) return [];
  // The scan lists notes where they really are; a root that is a link inside the vault is matched by its real
  // location and its notes are reported under the configured spelling, which reads and writes go through.
  const realRoot = await vault.resolved(root).catch(() => root);
  const files = (await vault.markdown()).filter((file) => inFolder(file.path, realRoot) && !guarded(file.path))
    .map((file) => realRoot === root ? file : { ...file, path: `${root}${file.path.slice(realRoot.length)}` });
  let entries = [];
  try { entries = await fs.readdir(await vault.abs(root), { withFileTypes: true }); }
  catch { return []; }
  const found = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const relative = `${root}/${entry.name}`;
    if (await skip(relative)) continue;
    if (entry.isDirectory()) {
      const notes = files.filter((file) => inFolder(file.path, relative));
      const own = canonicalNotes(notes, relative);
      const note = own[0] ?? [...notes].sort((left, right) => right.modified - left.modified)[0];
      found.push({ name: entry.name, path: relative, note: note?.path ?? null, own: own.map((file) => file.path) });
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      found.push({ name: entry.name.slice(0, -3), path: relative, note: relative, own: [relative] });
    }
  }
  const result = [];
  for (const item of found.sort((left, right) => left.path < right.path ? -1 : 1)) {
    const fields = item.note ? await noteFields(vault, item.note) : {};
    // Opted out of AI: `tangrow_ai: false` (a quoted "false" is treated the same, to stay on the private side).
    if (fields.tangrow_ai === false || fields.tangrow_ai === 'false') continue;
    // A note at the area root that names its area is a member, not an area of its own.
    if (role === 'area' && item.path === item.note && fields.tangrow_kind === 'note' && fields.tangrow_area_member) continue;
    const own = [];
    for (const path of item.own) own.push(path === item.note ? fields : await noteFields(vault, path));
    // Like Tangrow's canonicalEntityStatus(): the statuses written in all of the folder's own notes count, and
    // they decide only when they agree (a README marked done closes the project even if the main note has none).
    // A folder without its own notes has no status: a finished meeting note does not close the project.
    const preferred = explicitStatus(fields);
    const written = own.map(explicitStatus).filter((value) => value !== undefined);
    const status = new Set(written.map(normalizeStatus)).size === 1 ? (written.find((value) => value === preferred) ?? written[0]) : undefined;
    // Like Tangrow's projectMetadataOwner(): each property belongs to the first own note that sets or clears it.
    const owned = (property) => {
      const value = own.find((note) => note[property] === null || (typeof note[property] === 'string' && note[property].trim()))?.[property];
      return typeof value === 'string' ? value : undefined;
    };
    const type = role === 'project' ? owned('tangrow_project_type') : undefined;
    const area = role === 'project' ? owned('tangrow_area') : undefined;
    result.push({
      name: item.name,
      path: item.path,
      note: item.note,
      ...(role !== 'resource' && status ? { status } : {}),
      ...(type ? { type } : {}),
      ...(area ? { area } : {})
    });
  }
  return result;
}

async function resolveEntity(vault, settings, role, query) {
  const root = role === 'project' ? settings.projectFolder : settings.areaFolder;
  const list = await entities(vault, settings, root, role);
  const wanted = key(String(query).replace(/^\[\[|\]\]$/g, '').replace(/\|.*$/, '').replace(/\.md$/i, ''));
  const named = list.filter((item) => [item.name, item.path, item.note?.replace(/\.md$/i, '')].some((value) => value && key(value) === wanted));
  const names = list.map((item) => item.name);
  // A done or archived project no longer takes new tasks; Tangrow leaves it off its open project lists.
  const matches = role === 'project' ? named.filter((item) => !['done', 'archived'].includes(normalizeStatus(item.status))) : named;
  if (matches.length > 1) throw new Failure('ambiguous', `More than one ${role} matches "${query}".`, { candidates: matches.map((item) => item.path) });
  const match = matches[0];
  if (!match && named.length) {
    throw new Failure('project_closed', `The project "${named[0].name}" is ${named[0].status}. Ask the user whether to reopen it in Tangrow or use another project.`, { path: named[0].path, status: named[0].status });
  }
  if (!match) throw new Failure(`${role}_not_found`, `No existing ${role} named "${query}". Do not guess another one: ask the user.`, { [`${role}s`]: names });
  if (!match.note) throw new Failure(`${role}_without_note`, `The ${role} "${match.name}" has no Markdown note to link to.`);
  return match;
}

// ---------- idempotency ----------

/** A note's text, or only its first MAX_SCAN_BYTES for a larger note: the properties are at the top. */
async function readHead(vault, file) {
  if (file.size <= MAX_SCAN_BYTES) return vault.read(file.path);
  const handle = await fs.open(await vault.abs(file.path), 'r');
  try {
    const buffer = Buffer.alloc(MAX_SCAN_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_SCAN_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}

async function findByExternalId(vault, id) {
  for (const file of await vault.markdown()) {
    // A capture later expanded past the scan size still carries its id in its properties.
    let content;
    try { content = await readHead(vault, file); }
    catch { continue; }
    if (!content.includes(id)) continue;
    const fields = frontmatter(content);
    if (fields.tangrow_external_id === id) return { path: file.path, kind: fields.tangrow_kind };
  }
  return null;
}

async function existingFor(vault, id, kind) {
  const found = await findByExternalId(vault, id);
  if (found && found.kind !== kind) throw new Failure('id_in_use', `The id ${id} already belongs to ${found.path} (${found.kind ?? 'no kind'}). Use a different --id.`, { path: found.path });
  return found;
}

// ---------- writes ----------

async function createExclusive(vault, folder, title, content) {
  const folderPath = await vault.abs(folder);
  await fs.mkdir(folderPath, { recursive: true });
  for (let suffix = 1; suffix < 1000; suffix++) {
    const name = suffix === 1 ? `${title}.md` : `${title} (${suffix}).md`;
    const relative = `${folder}/${name}`;
    try {
      await fs.writeFile(await vault.abs(relative), content, { flag: 'wx' });
      return relative;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Failure('exists', `Too many notes named ${title}.`);
}

async function plannedPath(vault, folder, title) {
  for (let suffix = 1; suffix < 1000; suffix++) {
    const relative = `${folder}/${suffix === 1 ? `${title}.md` : `${title} (${suffix}).md`}`;
    if (!(await exists(await vault.abs(relative)))) return relative;
  }
  throw new Failure('exists', `Too many notes named ${title}.`);
}

const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 30000;

/**
 * Lock files live in the system temporary folder, not in the vault, so a sync client or git never picks one
 * up, even one left by a crashed run. TANGROW_LOCK_DIR overrides the folder.
 */
function lockFile(name) {
  const folder = process.env.TANGROW_LOCK_DIR || path.join(os.tmpdir(), 'tangrow-agent-locks');
  return path.join(folder, `${createHash('sha256').update(name).digest('hex').slice(0, 32)}.lock`);
}

/**
 * Holds a lock named `name` while `work` runs, so two runs of this script (several tasks from one
 * message, or two agents) take turns. A lock older than LOCK_STALE_MS is left over from a crashed run
 * and is taken over.
 */
async function withLock(name, work) {
  const lock = lockFile(name);
  await fs.mkdir(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.writeFile(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const stat = await fs.stat(lock).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) { await fs.rm(lock, { force: true }); continue; }
      if (Date.now() > deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, 50 + Math.floor(Math.random() * 100)));
    }
  }
  try { return { value: await work() }; }
  finally { await fs.rm(lock, { force: true }); }
}

/**
 * Runs `work` while holding a lock for one message id in this vault, so a retry that starts while the first
 * run is still writing waits, then finds the first run's note instead of writing a second one. The file list
 * is read again inside the lock so the waiting run sees the new note.
 */
async function withIdLock(vault, id, work) {
  const held = await withLock(`id\0${vault.real}\0${id}`, () => {
    vault.files = null;
    return work();
  });
  if (!held) throw new Failure('busy', `Another run is still writing message ${id}. Try again in a moment.`);
  return held.value;
}

/**
 * Appends to an existing note without touching what is already there. The note is re-read just before
 * writing; if it changed in the meantime (Obsidian or a sync client wrote to it), the append starts over.
 * The new text is appended to the file in place, never swapped in as a new copy, so a save that lands
 * while this runs is kept and the note keeps its identity and creation time.
 */
async function appendToNote(vault, relative, transform) {
  const target = await vault.abs(relative);
  const real = await fs.realpath(target).catch(() => target);
  const held = await withLock(`note\0${real}`, () => appendUnlocked(target, relative, transform));
  if (!held) throw new Failure('busy', `${relative} is being updated by another run. Try again later, or keep the item as a capture.`);
  return held.value;
}

async function appendUnlocked(target, relative, transform) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let stat;
    try { stat = await fs.lstat(target); }
    catch (error) { if (error.code === 'ENOENT') throw new Failure('no_task_overview', `The task overview ${relative} does not exist. Choose an existing note in Tangrow settings.`); throw error; }
    if (!stat.isFile()) throw new Failure('no_task_overview', `The task overview ${relative} is not a regular file.`);
    const before = await fs.readFile(target, 'utf8');
    const next = transform(before);
    if (next === null) return false;
    if (!next.startsWith(before)) throw new Error('appendToNote only appends.');
    const again = await fs.readFile(target, 'utf8');
    if (again !== before) continue;
    await fs.appendFile(target, next.slice(before.length));
    return true;
  }
  throw new Failure('busy', `${relative} kept changing while appending. Try again later, or keep the item as a capture.`);
}

// ---------- commands ----------

async function context(options, env) {
  const vault = await Vault.open(options.vault ?? env.TANGROW_VAULT, configDir(options, env));
  const { settings, warnings } = await loadSettings(vault);
  return { vault, settings, warnings, via: viaName(options.via ?? env.TANGROW_VIA), timeZone: timeZoneName(options.tz ?? env.TANGROW_TZ), now: clock(env) };
}

function configDir(options, env) {
  const dir = options['config-dir'] ?? env.TANGROW_CONFIG_DIR ?? '.obsidian';
  if (!/^\.[^/\\]+$/.test(dir) || dir === '..') throw new Failure('usage', 'The Obsidian config folder must be a single hidden folder name such as .obsidian.');
  return dir;
}

async function readBody(options, stdin) {
  if (options.stdin) return stdin();
  return options.text ?? options.body ?? '';
}

const COMMANDS = {
  async config(options, env) {
    const ctx = await context(options, env);
    const time = zoned(ctx.now, ctx.timeZone);
    return {
      vault: ctx.vault.root,
      settings: ctx.settings,
      via: ctx.via,
      mode: ['capture', 'suggest', 'auto'].includes(env.TANGROW_MODE) ? env.TANGROW_MODE : 'suggest',
      timeZone: ctx.timeZone,
      today: time.day,
      weekday: time.weekday,
      now: time.iso,
      warnings: ctx.warnings
    };
  },

  async context(options, env) {
    const ctx = await context(options, env);
    const { vault, settings } = ctx;
    const projects = await entities(vault, settings, settings.projectFolder, 'project');
    const overview = settings.taskOverviewPath;
    let overviewExists = false;
    try { overviewExists = (await fs.lstat(await vault.abs(overview))).isFile(); } catch { overviewExists = false; }
    return {
      inbox: settings.inboxFolder,
      taskOverview: { path: overview, exists: overviewExists },
      projects,
      projectTypes: [...new Set(projects.map((project) => project.type).filter(Boolean))].sort(),
      areas: await entities(vault, settings, settings.areaFolder, 'area'),
      resources: (await entities(vault, settings, settings.resourcesFolder, 'resource')).map(({ name, path: entry }) => ({ name, path: entry })),
      warnings: ctx.warnings
    };
  },

  async capture(options, env, stdin) {
    const id = messageId(options.id);
    const body = String(await readBody(options, stdin)).trim();
    if (!body) throw new Failure('invalid', 'Nothing to capture. Pass --text or --stdin.');
    if (body.length > MAX_TEXT) throw new Failure('invalid', 'This message is too long for one capture.');
    const ctx = await context(options, env);
    const { vault, settings } = ctx;
    const folder = await writableFolder(vault, settings, settings.inboxFolder, 'inbox');
    const write = async () => {
      const existing = await existingFor(vault, id, 'capture');
      if (existing) return { created: false, kind: 'capture', path: existing.path };
      const time = zoned(ctx.now, ctx.timeZone);
      const title = `${settings.language === 'en' ? 'Capture' : '速记'} ${time.stamp}`;
      const content = noteContent(title, body, { tangrow_kind: 'capture', created: time.iso, tangrow_via: ctx.via, tangrow_external_id: id });
      if (options['dry-run']) return { created: false, dryRun: true, kind: 'capture', path: await plannedPath(vault, folder, title) };
      return { created: true, kind: 'capture', path: await createExclusive(vault, folder, title, content) };
    };
    return options['dry-run'] ? write() : withIdLock(vault, id, write);
  },

  async 'add-task'(options, env) {
    const id = messageId(options.id);
    const text = taskText(options.text ?? '');
    let due = options.due ? taskDate(options.due) : undefined;
    // A due date written in the text counts; a second one from --due would give the task two.
    const written = writtenDue(text);
    if (written && due && written !== due) throw new Failure('invalid', `The text already has the due date ${written}, but --due says ${due}. Keep one.`);
    if (written) due = undefined;
    const ctx = await context(options, env);
    const { vault, settings } = ctx;
    const overview = settings.taskOverviewPath;
    await assertWritable(vault, settings, overview, 'The task overview is inside the archive, companion or a hidden folder. Fix it in Tangrow settings.');
    const project = options.project ? await resolveEntity(vault, settings, 'project', options.project) : null;
    const area = options.area ? await resolveEntity(vault, settings, 'area', options.area) : null;
    const marker = `<!-- tangrow-agent:${uuidv5(`task:${id}`)} -->`;
    const links = [project, area].filter(Boolean).map((item) => item.note);
    const linkTexts = [];
    for (const note of links) linkTexts.push(`[[${await vault.linkText(note)}]]`);
    const line = [`- [ ] ${text}`, due ? `📅 ${due}` : '', ...linkTexts, marker].filter(Boolean).join(' ');
    const result = { kind: 'task', path: overview, line, ...(project ? { project: project.note } : {}), ...(area ? { area: area.note } : {}) };
    if (options['dry-run']) {
      const current = await vault.read(overview).catch(() => { throw new Failure('no_task_overview', `The task overview ${overview} does not exist. Choose an existing note in Tangrow settings.`); });
      return { ...result, created: false, dryRun: true, duplicate: current.includes(marker) };
    }
    const created = await appendToNote(vault, overview, (content) => content.includes(marker) ? null : appendTaskLine(content, line));
    return { ...result, created };
  },

  async 'new-project'(options, env, stdin) {
    const id = messageId(options.id);
    const name = safeTitle(options.name ?? '');
    const type = options.type?.trim() || undefined;
    if (type && (type.length > 60 || /[\r\n]/.test(type))) throw new Failure('invalid', 'Use a project type of 1-60 characters on one line.');
    const body = String(await readBody(options, stdin));
    const ctx = await context(options, env);
    const { vault, settings } = ctx;
    const root = await writableFolder(vault, settings, settings.projectFolder, 'project');
    const write = async () => {
      const existing = await existingFor(vault, id, 'project');
      if (existing) return { created: false, kind: 'project', path: existing.path };
      const folder = `${root}/${name}`;
      await assertWritable(vault, settings, folder, 'That project folder would be inside the archive, companion or a hidden folder.');
      // An empty folder is what an interrupted earlier attempt leaves behind; anything else is a real project.
      const reuse = await emptyFolder(await vault.abs(folder));
      if (!reuse && await exists(await vault.abs(folder))) throw new Failure('project_exists', `A project folder named ${name} already exists. Link to it instead of creating it again.`, { path: folder });
      const area = options.area ? await resolveEntity(vault, settings, 'area', options.area) : null;
      const time = zoned(ctx.now, ctx.timeZone);
      const file = `${folder}/${name}.md`;
      const fields = {
        tangrow_kind: 'project',
        tangrow_status: 'open',
        created: time.iso,
        tangrow_project_type: type,
        tangrow_area: area ? `[[${await vault.linkText(area.note, [file])}]]` : undefined,
        tangrow_via: ctx.via,
        tangrow_external_id: id
      };
      if (options['dry-run']) return { created: false, dryRun: true, kind: 'project', path: file };
      await fs.mkdir(await vault.abs(root), { recursive: true });
      try { if (!reuse) await fs.mkdir(await vault.abs(folder)); }
      catch (error) {
        if (error.code === 'EEXIST') throw new Failure('project_exists', `A project folder named ${name} already exists. Link to it instead of creating it again.`, { path: folder });
        throw error;
      }
      await fs.writeFile(await vault.abs(file), noteContent(name, body, fields), { flag: 'wx' });
      return { created: true, kind: 'project', path: file, ...(area ? { area: area.note } : {}) };
    };
    return options['dry-run'] ? write() : withIdLock(vault, id, write);
  }
};

const OPTIONS = {
  vault: { type: 'string' },
  'config-dir': { type: 'string' },
  tz: { type: 'string' },
  via: { type: 'string' },
  id: { type: 'string' },
  text: { type: 'string' },
  body: { type: 'string' },
  stdin: { type: 'boolean' },
  due: { type: 'string' },
  project: { type: 'string' },
  area: { type: 'string' },
  name: { type: 'string' },
  type: { type: 'string' },
  'dry-run': { type: 'boolean' },
  help: { type: 'boolean' },
  version: { type: 'boolean' }
};

const USAGE = `tangrow.mjs ${VERSION}: whitelisted writes into a Tangrow vault.

Commands:
  config                                   Folder settings, today's date and warnings
  context                                  Existing projects, areas, resources and the task overview
  capture     --id ID (--text T | --stdin) Save a capture in the inbox
  add-task    --id ID --text T [--due YYYY-MM-DD] [--project P] [--area A]
                                           Append one task to the task overview
  new-project --id ID --name N [--type T] [--area A] [--body B | --stdin]
                                           Create a project folder and project note

Common: --vault (TANGROW_VAULT), --tz (TANGROW_TZ), --via (TANGROW_VIA),
        --config-dir (TANGROW_CONFIG_DIR, default .obsidian), --dry-run
`;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export async function run(argv, env = process.env, stdin = readStdin) {
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }); }
  catch (error) { return { ok: false, code: 'usage', error: error.message }; }
  const { values, positionals } = parsed;
  if (values.version) return { ok: true, version: VERSION };
  const command = positionals[0];
  if (values.help || !command) return { ok: true, usage: USAGE };
  const handler = COMMANDS[command];
  if (!handler || positionals.length > 1) return { ok: false, code: 'usage', error: `Unknown command. ${USAGE}` };
  try { return { ok: true, ...(await handler(values, env, stdin)) }; }
  catch (error) {
    if (error instanceof Failure) return { ok: false, code: error.code, error: error.message, ...error.details };
    return { ok: false, code: 'io', error: error instanceof Error ? error.message : String(error) };
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
const invoked = isMain();
if (invoked) {
  const result = await run(process.argv.slice(2));
  if (result.usage) process.stdout.write(result.usage);
  else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
