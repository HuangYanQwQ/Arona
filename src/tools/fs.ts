/**
 * Workspace-only filesystem tools for the model (docs/CONTRACTS.md §2.3, ARCHITECTURE §6.1).
 *
 * Every path is workspace-relative; after realpath resolution the target must stay inside
 * `challenge.workspace.root`. State/session/log dirs, `..`, absolute paths and symlink escapes
 * are rejected. Reads/writes are byte-capped and all output is redacted.
 */
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AronaToolResult } from "../types.js";
import type { ToolBuildDeps } from "../contracts.js";

export const MAX_READ_BYTES = 256 * 1024;
export const MAX_WRITE_BYTES = 1024 * 1024;
export const MAX_GREP_FILE_BYTES = 1024 * 1024;
export const MAX_GREP_MATCHES = 200;
export const MAX_LS_ENTRIES = 500;
export const MAX_LS_DEPTH = 4;

const MAX_LINE_PREVIEW = 2000;

export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathEscapeError";
  }
}

export class FsDeadlineError extends Error {
  constructor() {
    super("deadline exceeded");
    this.name = "FsDeadlineError";
  }
}

function isInside(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * True when the real path lies inside the reserved supervisor directory name under the
 * workspace root. Symlinks or alternate spellings that resolve there are rejected the same as
 * direct paths (defense in depth; handoffs live outside the workspace in stateDir).
 */
function relTouchesReserved(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  return rel.split(sep).some((s) => s === ".arona-supervisor");
}

function realpathOrUndefined(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function truncateText(s: string, maxBytes: number, marker = "…[truncated]"): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.byteLength <= maxBytes) return s;
  const room = Math.max(0, maxBytes - Buffer.byteLength(marker));
  return buf.subarray(0, room).toString("utf8") + marker;
}

interface ResolveResult {
  /** Workspace-relative normalized path (posix separators). */
  rel: string;
  /** Absolute real path (inside workspace). */
  real: string;
  /** Absolute workspace real root. */
  root: string;
}

/**
 * Validate and resolve a user/model supplied path against the workspace root.
 * - rejects empty/NUL/absolute/`..` segments
 * - rejects state/session/logs dirs and anything outside the workspace
 * - for existing targets: realpath must stay inside the workspace realpath
 * - for new targets: the deepest existing ancestor must stay inside the workspace and not be a symlink
 */
export function resolveWorkspacePath(workspaceRoot: string, input: string, opts: { mustExist?: boolean } = {}): ResolveResult {
  if (typeof input !== "string" || input.length === 0) throw new PathEscapeError("path must be a non-empty string");
  if (input.includes("\0")) throw new PathEscapeError("path contains NUL byte");
  if (isAbsolute(input)) throw new PathEscapeError("absolute paths are not allowed; use a workspace-relative path");
  const rawSegments = input.split(/[\\/]+/).filter((s) => s.length > 0);
  if (rawSegments.length === 0) throw new PathEscapeError("path is empty");
  if (rawSegments.some((s) => s === "..")) throw new PathEscapeError("parent directory traversal ('..') is not allowed");
  if (rawSegments.some((s) => s === ".")) {
    // Normalize away explicit "." but keep validation strict on everything else.
  }
  const cleanSegments = rawSegments.filter((s) => s !== ".");
  if (cleanSegments.length === 0) throw new PathEscapeError("path is empty");
  // Reserved supervisor path name: rejected as defense in depth so model file tools can never
  // touch it. Cross-round handoffs now live in root-only ARONA_STATE_DIR/handoffs/ (outside the
  // workspace), not here.
  if (cleanSegments.some((s) => s === ".arona-supervisor")) {
    throw new PathEscapeError("path uses a reserved supervisor directory");
  }

  // Explicitly reject state-ish directory names at the workspace level.
  const rootReal = realpathOrUndefined(workspaceRoot);
  if (!rootReal) throw new PathEscapeError("workspace root does not exist");
  const abs = resolve(rootReal, ...cleanSegments);
  const rel = relative(rootReal, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new PathEscapeError("path escapes workspace");

  // Existing path: realpath must remain inside workspace realpath.
  const existingReal = realpathOrUndefined(abs);
  if (existingReal) {
    if (!isInside(rootReal, existingReal)) throw new PathEscapeError("path resolves outside workspace (symlink escape)");
    if (relTouchesReserved(rootReal, existingReal)) throw new PathEscapeError("path resolves into a reserved supervisor directory");
    return { rel: relative(rootReal, existingReal).split(sep).join("/"), real: existingReal, root: rootReal };
  }
  if (opts.mustExist) throw new PathEscapeError("file does not exist");

  // Non-existing path: walk up to the nearest existing ancestor, require it resolves inside the workspace.
  // `tail` starts with the target basename so the returned path includes the file itself.
  let ancestor = dirname(abs);
  const tail: string[] = [basename(abs)];
  for (;;) {
    if (isInside(rootReal, ancestor)) {
      const ancReal = realpathOrUndefined(ancestor);
      if (!ancReal) {
        // ancestor removed concurrently; step up
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        tail.unshift(basename(ancestor));
        ancestor = parent;
        continue;
      }
      if (!isInside(rootReal, ancReal)) throw new PathEscapeError("path resolves outside workspace (symlink escape)");
      const targetReal = tail.length > 0 ? join(ancReal, ...tail) : ancReal;
      if (!isInside(rootReal, targetReal)) throw new PathEscapeError("path escapes workspace");
      if (relTouchesReserved(rootReal, targetReal)) throw new PathEscapeError("path resolves into a reserved supervisor directory");
      const relTarget = relative(rootReal, targetReal).split(sep).join("/");
      return { rel: relTarget, real: targetReal, root: rootReal };
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    tail.unshift(basename(ancestor));
    ancestor = parent;
  }
  throw new PathEscapeError("path escapes workspace");
}

function deadlineResult(deps: ToolBuildDeps): AronaToolResult | undefined {
  if (Date.now() > deps.challenge.deadlineMs) {
    return { ok: false, summary: "deadline exceeded", error: "deadline exceeded" };
  }
  return undefined;
}

export function createFsTools(deps: ToolBuildDeps): ToolDefinition[] {
  const { services, challenge } = deps;
  const redactor = services.redactor;
  const wsRoot = challenge.workspace.root;

  const fail = (summary: string): AronaToolResult => ({ ok: false, summary, error: summary });

  const aronaRead: ToolDefinition = {
    name: "arona_read",
    label: "Read workspace file",
    description:
      "Read a text file inside the task workspace. Path must be workspace-relative (e.g. 'artifacts/out.txt'). Supports offset/limit in lines and a 256 KiB byte cap. Binary files are reported, not dumped.",
    parameters: Type.Object({
      path: Type.String({ minLength: 1, description: "Workspace-relative file path" }),
      offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based starting line" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000, description: "Max lines to return" })),
    }),
    execute: async (_toolCallId, params) => {
      const p = params as { path: string; offset?: number; limit?: number };
      const dl = deadlineResult(deps);
      if (dl) return { content: [{ type: "text", text: JSON.stringify(dl) }], details: dl };
      try {
        const resolved = resolveWorkspacePath(wsRoot, p.path, { mustExist: true });
        const st = statSync(resolved.real);
        if (st.isDirectory()) {
          const r = fail("path is a directory; use arona_ls");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        if (!st.isFile()) {
          const r = fail("not a regular file");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const cap = Math.min(st.size, MAX_READ_BYTES);
        const fd = openSync(resolved.real, "r");
        let text: string;
        try {
          const buf = Buffer.allocUnsafe(cap);
          const n = readSync(fd, buf, 0, cap, 0);
          const slice = buf.subarray(0, n);
          if (isBinaryBuffer(slice)) {
            const r: AronaToolResult = {
              ok: true,
              summary: `[binary file, ${st.size} bytes]`,
              data: { path: resolved.rel, size: st.size, binary: true, truncated: st.size > MAX_READ_BYTES },
            };
            return { content: [{ type: "text", text: JSON.stringify({ ...r, summary: r.summary }) }], details: r };
          }
          text = slice.toString("utf8");
        } finally {
          closeSync(fd);
        }
        let truncated = st.size > MAX_READ_BYTES;
        if (Buffer.byteLength(text, "utf8") > MAX_READ_BYTES) {
          text = truncateText(text, MAX_READ_BYTES);
          truncated = true;
        }
        const allLines = text.split("\n");
        const offset = p.offset && p.offset > 0 ? Math.floor(p.offset) : 1;
        const limit = p.limit && p.limit > 0 ? Math.min(Math.floor(p.limit), 5000) : 2000;
        const sliceLines = allLines.slice(offset - 1, offset - 1 + limit);
        if (sliceLines.length < allLines.length - (offset - 1)) truncated = true;
        let rendered = sliceLines.join("\n");
        if (Buffer.byteLength(rendered, "utf8") > MAX_READ_BYTES) {
          rendered = truncateText(rendered, MAX_READ_BYTES);
          truncated = true;
        }
        rendered = redactor.redactString(rendered);
        const result: AronaToolResult = {
          ok: true,
          summary: rendered,
          data: {
            path: resolved.rel,
            size: st.size,
            offset,
            lines: sliceLines.length,
            truncated,
          },
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const r = fail(redactor.redactString(msg));
        return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
      }
    },
  };

  const aronaWrite: ToolDefinition = {
    name: "arona_write",
    label: "Write workspace file",
    description:
      "Create or overwrite a file inside the task workspace (workspace-relative path, max 1 MiB). Missing parent directories inside the workspace are created. Cannot escape the workspace via '..', absolute paths or symlinks.",
    parameters: Type.Object({
      path: Type.String({ minLength: 1, description: "Workspace-relative file path" }),
      content: Type.String({ description: "File contents (UTF-8 text, max 1 MiB)" }),
      append: Type.Optional(Type.Boolean({ description: "Append instead of overwrite" })),
    }),
    execute: async (_toolCallId, params) => {
      const p = params as { path: string; content: string; append?: boolean };
      const dl = deadlineResult(deps);
      if (dl) return { content: [{ type: "text", text: JSON.stringify(dl) }], details: dl };
      try {
        if (typeof p.content !== "string") {
          const r = fail("content must be a string");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const bytes = Buffer.byteLength(p.content, "utf8");
        if (bytes > MAX_WRITE_BYTES) {
          const r = fail(`write exceeds max size (${bytes} > ${MAX_WRITE_BYTES} bytes)`);
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        // Reject any symlink component (target or intermediate directory) before writing.
        if (typeof p.path !== "string" || isAbsolute(p.path)) {
          const r = fail("absolute paths are not allowed; use a workspace-relative path");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const probeSegments = p.path.split(/[\\/]+/).filter((s) => s.length > 0);
        if (probeSegments.length === 0) {
          const r = fail("path is empty");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        {
          let cursor = realpathOrUndefined(wsRoot);
          if (!cursor) {
            const r = fail("workspace root does not exist");
            return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
          }
          for (const seg of probeSegments) {
            if (seg === "..") break;
            cursor = resolve(cursor, seg);
            try {
              const lst = lstatSync(cursor);
              if (lst.isSymbolicLink()) {
                const r = fail("refusing to write through a symlink");
                return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
              }
            } catch {
              break; // new component: remaining children do not exist yet
            }
          }
        }
        const resolved = resolveWorkspacePath(wsRoot, p.path);
        // Must not overwrite a directory.
        const existingReal = realpathOrUndefined(resolved.real);
        if (existingReal) {
          const est = statSync(existingReal);
          if (est.isDirectory()) {
            const r = fail("target is a directory");
            return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
          }
        }
        let existingSize = 0;
        if (p.append) {
          try {
            existingSize = statSync(resolved.real).size;
          } catch {
            existingSize = 0;
          }
          if (existingSize + bytes > MAX_WRITE_BYTES) {
            const r = fail(`append exceeds max size (${existingSize + bytes} > ${MAX_WRITE_BYTES} bytes)`);
            return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
          }
        }
        // Final escape re-check immediately before touching disk.
        const finalResolved = resolveWorkspacePath(wsRoot, resolved.rel);
        const wsRootReal = realpathOrUndefined(wsRoot) ?? wsRoot;
        mkdirSync(dirname(finalResolved.real), { recursive: true });
        // Re-verify after mkdir in case of race-created symlinks: the parent must resolve inside
        // the workspace and the final component must not be a symlink.
        const recheckParent = realpathOrUndefined(dirname(finalResolved.real));
        if (!recheckParent || !isInside(wsRootReal, recheckParent)) {
          const r = fail("path resolves outside workspace (symlink escape)");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const writeTarget = join(recheckParent, basename(finalResolved.real));
        try {
          if (lstatSync(writeTarget).isSymbolicLink()) {
            const r = fail("refusing to write through a symlink");
            return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
          }
        } catch {
          /* new file */
        }
        if (p.append) {
          const prev = readFileSync(writeTarget, "utf8");
          writeFileSync(writeTarget, prev + p.content, { encoding: "utf8" });
        } else {
          writeFileSync(writeTarget, p.content, { encoding: "utf8" });
        }
        const st = statSync(writeTarget);
        const result: AronaToolResult = {
          ok: true,
          summary: `wrote ${st.size} bytes to ${resolved.rel}`,
          data: { path: resolved.rel, bytes: st.size, mode: p.append ? "append" : "overwrite" },
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const r = fail(redactor.redactString(msg));
        return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
      }
    },
  };

  const aronaEdit: ToolDefinition = {
    name: "arona_edit",
    label: "Edit workspace file",
    description:
      "Replace an exact text occurrence in a workspace file. The old string must match exactly once (otherwise the edit is rejected). Returns a short diff summary. Max file size 1 MiB.",
    parameters: Type.Object({
      path: Type.String({ minLength: 1, description: "Workspace-relative file path" }),
      old_string: Type.String({ minLength: 1, description: "Exact text to replace (must be unique)" }),
      new_string: Type.String({ description: "Replacement text" }),
    }),
    execute: async (_toolCallId, params) => {
      const p = params as { path: string; old_string: string; new_string: string };
      const dl = deadlineResult(deps);
      if (dl) return { content: [{ type: "text", text: JSON.stringify(dl) }], details: dl };
      try {
        const resolved = resolveWorkspacePath(wsRoot, p.path, { mustExist: true });
        const st = statSync(resolved.real);
        if (!st.isFile()) {
          const r = fail("not a regular file");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        if (st.size > MAX_WRITE_BYTES) {
          const r = fail(`file too large to edit (${st.size} > ${MAX_WRITE_BYTES} bytes)`);
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const original = readFileSync(resolved.real, "utf8");
        const first = original.indexOf(p.old_string);
        if (first < 0) {
          const r = fail("old_string not found in file");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const second = original.indexOf(p.old_string, first + 1);
        if (second >= 0) {
          const r = fail("old_string is not unique (multiple matches); include more context");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const updated = original.slice(0, first) + p.new_string + original.slice(first + p.old_string.length);
        if (Buffer.byteLength(updated, "utf8") > MAX_WRITE_BYTES) {
          const r = fail(`resulting file exceeds max size (${Buffer.byteLength(updated, "utf8")} > ${MAX_WRITE_BYTES} bytes)`);
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const finalResolved = resolveWorkspacePath(wsRoot, resolved.rel, { mustExist: true });
        writeFileSync(finalResolved.real, updated, { encoding: "utf8" });
        const oldLine = original.slice(0, first).split("\n").length;
        const oldLines = p.old_string.split("\n").length;
        const newLines = p.new_string.split("\n").length;
        const removed = oldLines;
        const added = newLines;
        const linesDelta = newLines - oldLines;
        const redactedOld = truncateText(redactor.redactString(p.old_string), 200);
        const redactedNew = truncateText(redactor.redactString(p.new_string), 200);
        const result: AronaToolResult = {
          ok: true,
          summary: `edited ${resolved.rel} at line ${oldLine}: -${removed} +${added} lines\n- ${redactedOld}\n+ ${redactedNew}`,
          data: {
            path: resolved.rel,
            line: oldLine,
            lines_added: added,
            lines_removed: removed,
            lines_delta: linesDelta,
            bytes: Buffer.byteLength(updated, "utf8"),
          },
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const r = fail(redactor.redactString(msg));
        return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
      }
    },
  };

  const aronaLs: ToolDefinition = {
    name: "arona_ls",
    label: "List workspace directory",
    description:
      "List files and directories inside the task workspace recursively (depth ≤ 4, max 500 entries). Returns workspace-relative paths with sizes; symlinks are not followed outside the workspace.",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Workspace-relative directory (default '.')" })),
      depth: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LS_DEPTH })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LS_ENTRIES })),
    }),
    execute: async (_toolCallId, params) => {
      const p = params as { path?: string; depth?: number; limit?: number };
      const dl = deadlineResult(deps);
      if (dl) return { content: [{ type: "text", text: JSON.stringify(dl) }], details: dl };
      try {
        const inputPath = p.path && p.path.length > 0 ? p.path : ".";
        let resolved: ResolveResult;
        if (inputPath === "." || inputPath === "./") {
          const rootReal = realpathOrUndefined(wsRoot);
          if (!rootReal) {
            const r = fail("workspace root does not exist");
            return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
          }
          resolved = { rel: ".", real: rootReal, root: rootReal };
        } else {
          resolved = resolveWorkspacePath(wsRoot, inputPath, { mustExist: true });
        }
        const st = statSync(resolved.real);
        if (!st.isDirectory()) {
          const r = fail("not a directory");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const maxDepth = p.depth && p.depth > 0 ? Math.min(Math.floor(p.depth), MAX_LS_DEPTH) : 2;
        const maxEntries = p.limit && p.limit > 0 ? Math.min(Math.floor(p.limit), MAX_LS_ENTRIES) : 200;
        const entries: Array<{ path: string; type: "file" | "dir" | "symlink"; size: number }> = [];
        let truncated = false;
        const rootReal = realpathOrUndefined(wsRoot) ?? wsRoot;
        const walk = (dirAbs: string, relDir: string, depth: number): void => {
          if (truncated) return;
          let items;
          try {
            items = readdirSync(dirAbs, { withFileTypes: true });
          } catch {
            return;
          }
          items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          for (const item of items) {
            if (entries.length >= maxEntries) {
              truncated = true;
              return;
            }
            const full = join(dirAbs, item.name);
            const relItem = relDir === "." ? item.name : `${relDir}/${item.name}`;
            if (item.isSymbolicLink()) {
              // Report symlink but never follow it.
              entries.push({ path: relItem, type: "symlink", size: 0 });
              continue;
            }
            if (item.isDirectory()) {
              entries.push({ path: relItem, type: "dir", size: 0 });
              if (depth < maxDepth) {
                const realSub = realpathOrUndefined(full);
                if (realSub && isInside(rootReal, realSub)) walk(realSub, relItem, depth + 1);
              }
              continue;
            }
            if (item.isFile()) {
              let size = 0;
              try {
                size = lstatSync(full).size;
              } catch {
                size = 0;
              }
              entries.push({ path: relItem, type: "file", size });
            }
          }
        };
        walk(resolved.real, resolved.rel, 1);
        const listing = redactor.redactString(entries.map((e) => `${e.type === "dir" ? "d" : e.type === "symlink" ? "l" : "-"} ${e.size.toString().padStart(10)} ${e.path}`).join("\n"));
        const result: AronaToolResult = {
          ok: true,
          summary: listing.length > 0 ? listing : "(empty directory)",
          data: { path: resolved.rel, entries, count: entries.length, truncated },
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const r = fail(redactor.redactString(msg));
        return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
      }
    },
  };

  const aronaGrep: ToolDefinition = {
    name: "arona_grep",
    label: "Grep workspace files",
    description:
      "Search text files inside the task workspace with a JavaScript regular expression (case-sensitive unless ignore_case=true). Skips binary files and files > 1 MiB; returns file:line matches (max 200). Optional path prefix restricts the directory.",
    parameters: Type.Object({
      pattern: Type.String({ minLength: 1, maxLength: 1000, description: "JavaScript regex pattern" }),
      path: Type.Optional(Type.String({ description: "Workspace-relative subdirectory or file to search" })),
      ignore_case: Type.Optional(Type.Boolean({ description: "Case-insensitive search" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_GREP_MATCHES })),
      glob: Type.Optional(Type.String({ description: "Optional regex on workspace-relative file path" })),
    }),
    execute: async (_toolCallId, params) => {
      const p = params as { pattern: string; path?: string; ignore_case?: boolean; limit?: number; glob?: string };
      const dl = deadlineResult(deps);
      if (dl) return { content: [{ type: "text", text: JSON.stringify(dl) }], details: dl };
      try {
        let re: RegExp;
        try {
          re = new RegExp(p.pattern, p.ignore_case ? "i" : "");
        } catch {
          const r = fail("invalid regex pattern");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        let globRe: RegExp | undefined;
        if (p.glob) {
          try {
            globRe = new RegExp(p.glob);
          } catch {
            const r = fail("invalid glob regex");
            return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
          }
        }
        const rootReal = realpathOrUndefined(wsRoot);
        if (!rootReal) {
          const r = fail("workspace root does not exist");
          return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
        }
        const maxMatches = p.limit && p.limit > 0 ? Math.min(Math.floor(p.limit), MAX_GREP_MATCHES) : MAX_GREP_MATCHES;
        let searchAbs = rootReal;
        let searchRel = ".";
        if (p.path && p.path.length > 0 && p.path !== ".") {
          const resolved = resolveWorkspacePath(wsRoot, p.path, { mustExist: true });
          searchAbs = resolved.real;
          searchRel = resolved.rel;
        }
        const files: Array<{ abs: string; rel: string }> = [];
        const st = statSync(searchAbs);
        if (st.isFile()) {
          if (st.size <= MAX_GREP_FILE_BYTES) files.push({ abs: searchAbs, rel: searchRel });
        } else if (st.isDirectory()) {
          const walk = (dirAbs: string, relDir: string, depth: number): void => {
            if (depth > 8) return;
            let items;
            try {
              items = readdirSync(dirAbs, { withFileTypes: true });
            } catch {
              return;
            }
            items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            for (const item of items) {
              if (item.isSymbolicLink()) continue;
              const full = join(dirAbs, item.name);
              const relItem = relDir === "." ? item.name : `${relDir}/${item.name}`;
              if (item.isDirectory()) walk(full, relItem, depth + 1);
              else if (item.isFile()) {
                if (globRe && !globRe.test(relItem)) continue;
                let size = 0;
                try {
                  size = lstatSync(full).size;
                } catch {
                  continue;
                }
                if (size <= MAX_GREP_FILE_BYTES) files.push({ abs: full, rel: relItem });
              }
            }
          };
          walk(searchAbs, searchRel, 0);
        }
        const matches: Array<{ path: string; line: number; text: string }> = [];
        let truncated = false;
        let filesScanned = 0;
        outer: for (const f of files) {
          let buf: Buffer;
          try {
            buf = readFileSync(f.abs);
          } catch {
            continue;
          }
          if (isBinaryBuffer(buf)) continue;
          filesScanned += 1;
          const lines = buf.toString("utf8").split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i] ?? "";
            if (line.length > MAX_LINE_PREVIEW) {
              // Match against the full line but only return a bounded preview.
            }
            if (re.test(line)) {
              if (matches.length >= maxMatches) {
                truncated = true;
                break outer;
              }
              matches.push({
                path: f.rel,
                line: i + 1,
                text: truncateText(redactor.redactString(line), MAX_LINE_PREVIEW),
              });
            }
          }
        }
        const summary = matches.length === 0 ? "no matches" : redactor.redactString(matches.map((m) => `${m.path}:${m.line}: ${m.text}`).join("\n"));
        const result: AronaToolResult = {
          ok: true,
          summary: truncateText(summary, 24 * 1024),
          data: { matches, count: matches.length, truncated, files_scanned: filesScanned },
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const r = fail(redactor.redactString(msg));
        return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
      }
    },
  };

  return [aronaRead, aronaWrite, aronaEdit, aronaLs, aronaGrep];
}
