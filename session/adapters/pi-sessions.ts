import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

import { piSessionFolderFor, piSessionIdFromPath, piSessionRoots, piSettingsPath } from "../../server/core/pi-paths-core.ts";
import { parseJsonOrNull } from "../../shared/coerce.ts";

const SESSION_HEADER_MAX_BYTES = 64 * 1024;
const SessionHeader = z.object({ cwd: z.string() });

function settingsText(): string {
  try {
    return fs.readFileSync(piSettingsPath(process.env, os.homedir()), "utf8");
  } catch {
    return "";
  }
}

function entriesOf(folder: string): fs.Dirent[] {
  try {
    return fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

function piConversationRoots(): string[] {
  return piSessionRoots(process.env, os.homedir(), settingsText());
}

function piConversationFiles(conversationId: string): string[] {
  const matchingFiles = (folder: string, entries: fs.Dirent[]) =>
    entries.filter((entry) => entry.isFile() && piSessionIdFromPath(entry.name) === conversationId).map((entry) => path.join(folder, entry.name));
  return piConversationRoots().flatMap((root) => {
    const rootEntries = entriesOf(root);
    const projectFolders = rootEntries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name));
    return [...matchingFiles(root, rootEntries), ...projectFolders.flatMap((folder) => matchingFiles(folder, entriesOf(folder)))];
  });
}

function headerCwdOf(sessionFile: string): string | null {
  const descriptor = fs.openSync(sessionFile, "r");
  try {
    const start = Buffer.alloc(SESSION_HEADER_MAX_BYTES);
    const readBytes = fs.readSync(descriptor, start, 0, start.length, 0);
    const [headerLine] = start.toString("utf8", 0, readBytes).split("\n", 1);
    return SessionHeader.safeParse(parseJsonOrNull(headerLine)).data?.cwd ?? null;
  } finally {
    fs.closeSync(descriptor);
  }
}

function lastWrittenOf(sessionFiles: readonly string[]): string | undefined {
  return sessionFiles
    .map((sessionFile) => ({ sessionFile, mtimeMs: fs.statSync(sessionFile).mtimeMs }))
    .sort((first, second) => second.mtimeMs - first.mtimeMs)[0]?.sessionFile;
}

function realFolderOf(folder: string): string {
  try {
    return fs.realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
}

function piSessionArgs(cwd: string, conversationId: string | null): string[] {
  const realCwd = realFolderOf(cwd);
  const { folder, isSharedByProjects } = piSessionFolderFor(realCwd, process.env, os.homedir(), settingsText());
  const folderArgs = ["--session-dir", folder];
  if (conversationId === null) return folderArgs;
  const sessionFiles = piConversationFiles(conversationId);
  const opensHere = sessionFiles.some((sessionFile) => path.dirname(sessionFile) === folder && (!isSharedByProjects || headerCwdOf(sessionFile) === realCwd));
  const conversationToCopy = opensHere ? undefined : lastWrittenOf(sessionFiles);
  return [...folderArgs, ...(conversationToCopy === undefined ? [] : ["--fork", conversationToCopy]), "--session-id", conversationId];
}

export { piConversationFiles, piConversationRoots, piSessionArgs };
