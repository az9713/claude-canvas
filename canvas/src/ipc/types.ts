// IPC Message Types for Canvas Communication

import * as os from "os";
import * as path from "path";

// Platform detection for Windows support
export const isWindows = os.platform() === "win32";

// Messages sent from Controller (Claude) to Canvas
export type ControllerMessage =
  | { type: "close" }
  | { type: "update"; config: unknown }
  | { type: "ping" }
  | { type: "getSelection" }
  | { type: "getContent" };

// Messages sent from Canvas to Controller (Claude)
export type CanvasMessage =
  | { type: "ready"; scenario: string }
  | { type: "selected"; data: unknown }
  | { type: "cancelled"; reason?: string }
  | { type: "error"; message: string }
  | { type: "pong" }
  | { type: "selection"; data: { selectedText: string; startOffset: number; endOffset: number } | null }
  | { type: "content"; data: { content: string; cursorPosition: number } };

// Socket path convention (Unix)
export function getSocketPath(id: string): string {
  return `/tmp/canvas-${id}.sock`;
}

// TCP port allocation for Windows (range 34000-34999)
export function getPort(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  return 34000 + Math.abs(hash % 1000);
}

// Cross-platform temp path helper
export function getTempPath(filename: string): string {
  return path.join(os.tmpdir(), filename);
}

// Extract canvas ID from socket path
export function extractIdFromSocketPath(socketPath: string): string {
  const match = socketPath.match(/canvas-([^.\/\\]+)\.sock$/);
  return match ? match[1] : socketPath;
}
