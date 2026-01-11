# Porting claude-canvas to Windows/Git Bash: A Complete Guide

This document provides a comprehensive guide to adding Windows/Git Bash support to claude-canvas, a terminal-based canvas system originally designed for macOS/Linux. The lessons learned here apply broadly to any project porting Unix-based terminal applications to Windows.

## Table of Contents

1. [Executive Summary](#executive-summary)
2. [Architecture Overview](#architecture-overview)
3. [Key Technical Challenges](#key-technical-challenges)
4. [Implementation Details](#implementation-details)
5. [Bugs Encountered and Solutions](#bugs-encountered-and-solutions)
6. [Testing Strategy](#testing-strategy)
7. [Lessons Learned](#lessons-learned)
8. [Quick Reference](#quick-reference)

---

## Executive Summary

### What Was Ported

claude-canvas is an interactive terminal canvas system that allows Claude Code to spawn visual interfaces (calendars, documents, flight trackers, weather displays, system monitors) in separate terminal windows. The original implementation supported:

- **macOS**: iTerm2 (split panes), Apple Terminal (new windows)
- **Linux**: tmux (split panes)

This port added support for:

- **Windows**: Git Bash with mintty (new windows), Windows Terminal (split panes)

### Scope of Changes

| Component | Original | Windows Addition |
|-----------|----------|------------------|
| IPC Transport | Unix domain sockets | TCP localhost sockets |
| Terminal Spawning | AppleScript, tmux | mintty, Windows Terminal CLI |
| Path Handling | POSIX paths | Bidirectional path conversion |
| Config Passing | Shell command substitution | File-based config passing |
| Temp Files | `/tmp/` hardcoded | `os.tmpdir()` cross-platform |

### Files Modified

```
canvas/src/
├── cli.ts           # Added path conversion, --config-file option
├── terminal.ts      # Added Windows detection, mintty spawning, path conversion
└── ipc/
    ├── types.ts     # Added isWindows, getPort(), getTempPath()
    ├── server.ts    # Added TCP socket support
    └── client.ts    # Added TCP socket support
```

---

## Architecture Overview

### Original Architecture (macOS/Linux)

```
┌─────────────────┐     Unix Socket      ┌─────────────────┐
│                 │   /tmp/canvas-*.sock │                 │
│   Claude Code   │◄───────────────────►│  Canvas Process │
│   (Controller)  │                      │  (Ink/React)    │
│                 │                      │                 │
└────────┬────────┘                      └────────┬────────┘
         │                                        │
         │ spawn via:                             │ renders in:
         │ • AppleScript (iTerm2/Terminal)        │ • Split pane
         │ • tmux split-window                    │ • New window
         │                                        │
         ▼                                        ▼
┌─────────────────────────────────────────────────────────────┐
│                    Terminal Emulator                         │
│              (iTerm2 / Apple Terminal / tmux)               │
└─────────────────────────────────────────────────────────────┘
```

### Windows Architecture (Added)

```
┌─────────────────┐    TCP 127.0.0.1     ┌─────────────────┐
│                 │    port 34000-34999  │                 │
│   Claude Code   │◄───────────────────►│  Canvas Process │
│   (Controller)  │                      │  (Ink/React)    │
│                 │                      │                 │
└────────┬────────┘                      └────────┬────────┘
         │                                        │
         │ spawn via:                             │ renders in:
         │ • mintty -e bash -c "..."              │ • New mintty window
         │ • wt sp -V "bash -c ..."               │ • WT split pane
         │                                        │
         ▼                                        ▼
┌─────────────────────────────────────────────────────────────┐
│                    Terminal Emulator                         │
│              (mintty / Windows Terminal)                     │
└─────────────────────────────────────────────────────────────┘
```

### IPC Transport Decision

```
┌──────────────────────────────────────────────────────────────┐
│                    Platform Detection                         │
│                  os.platform() === "win32"                   │
└──────────────────────────┬───────────────────────────────────┘
                           │
              ┌────────────┴────────────┐
              │                         │
              ▼                         ▼
┌─────────────────────┐     ┌─────────────────────┐
│   Unix/macOS/Linux  │     │      Windows        │
│                     │     │                     │
│  Unix Domain Socket │     │   TCP Localhost     │
│  /tmp/canvas-*.sock │     │   127.0.0.1:34xxx   │
│                     │     │                     │
│  • Fast             │     │  • Works in Git Bash│
│  • File-based       │     │  • No special perms │
│  • Standard Unix    │     │  • Port from ID hash│
└─────────────────────┘     └─────────────────────┘
```

---

## Key Technical Challenges

### Challenge 1: Unix Sockets Don't Work in Git Bash

**Problem**: Git Bash runs on Windows but provides a Unix-like environment. However, Unix domain sockets (`/tmp/socket.sock`) are not supported because the underlying Windows kernel doesn't implement them (except in WSL).

**Solution**: Use TCP sockets on localhost as an alternative transport. The port number is deterministically derived from the canvas ID to ensure the controller and canvas connect to the same port.

```typescript
// Deterministic port from canvas ID (range: 34000-34999)
export function getPort(id: string): number {
  let hash = 0;
  for (const char of id) {
    hash = ((hash << 5) - hash) + char.charCodeAt(0);
  }
  return 34000 + Math.abs(hash % 1000);
}
```

**Why TCP on localhost?**
- Works identically across all platforms
- No filesystem permission issues
- Git Bash has full TCP/IP stack support
- Port range 34000-34999 avoids common port conflicts

### Challenge 2: Path Format Differences

**Problem**: Windows uses backslash paths (`C:\Users\...`) while Git Bash expects Unix-style paths (`/c/Users/...`). The codebase uses `import.meta.dir` which returns Windows-style paths even in Git Bash.

**Solution**: Bidirectional path conversion functions:

```
Windows Path                    Unix Path (Git Bash)
C:\Users\simon\file.txt   ──►  /c/Users/simon/file.txt
                           ◄──
```

```typescript
// Windows → Unix (for bash commands)
function toUnixPath(windowsPath: string): string {
  if (os.platform() !== "win32") return windowsPath;
  return windowsPath
    .replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)
    .replace(/\\/g, "/");
}

// Unix → Windows (for Node.js/Bun file operations)
function toWindowsPath(unixPath: string): string {
  if (os.platform() !== "win32") return unixPath;
  const match = unixPath.match(/^\/([a-zA-Z])\/(.*)/);
  if (match) {
    return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, "\\")}`;
  }
  return unixPath;
}
```

### Challenge 3: Terminal Spawning

**Problem**: macOS uses AppleScript to control terminals. Windows has no equivalent, and Git Bash terminals can't be controlled via Windows APIs.

**Solution**: Use `mintty`, the terminal emulator bundled with Git Bash:

```typescript
// Git Bash window spawning
async function spawnGitBashWindow(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const proc = spawn("mintty", [
      "--title", "Canvas",
      "-e", "bash", "-c", command,
    ]);
    proc.on("close", (code) => resolve(code === 0));
    proc.on("error", () => resolve(false));
  });
}
```

For Windows Terminal, use the `wt` CLI:

```typescript
// Windows Terminal split pane
async function spawnWindowsTerminal(command: string): Promise<boolean> {
  const args = [
    "-w", "0",           // Current window
    "sp",                // Split pane command
    "-V",                // Vertical split
    "--size", "0.67",    // 67% width for canvas
    "bash", "-c", command,
  ];
  const proc = spawn("wt", args, { shell: true });
  // ...
}
```

### Challenge 4: Shell Escaping

**Problem**: The original code passed config via shell command substitution:
```bash
./run-canvas.sh show document --config "$(cat /tmp/config.json)"
```

This breaks on Windows because:
1. The outer shell (cmd.exe or bash) may interpret `$()` differently
2. JSON content with special characters causes parsing errors
3. Quote escaping differs between shells

**Solution**: Pass config via file path instead of command substitution:

```typescript
// Before (broken on Windows):
command += ` --config "$(cat ${configFile})"`;

// After (works everywhere):
command += ` --config-file '${configFile}'`;
```

The CLI reads the file directly:
```typescript
if (options.configFile) {
  const filePath = toWindowsPath(options.configFile);
  const configContent = await Bun.file(filePath).text();
  config = JSON.parse(configContent);
}
```

---

## Implementation Details

### 1. IPC Types (`canvas/src/ipc/types.ts`)

Added platform detection and helpers:

```typescript
import * as os from "os";
import * as path from "path";

// Platform detection
export const isWindows = os.platform() === "win32";

// Cross-platform temp path
export function getTempPath(filename: string): string {
  return path.join(os.tmpdir(), filename);
}

// Deterministic port for Windows TCP sockets
export function getPort(id: string): number {
  let hash = 0;
  for (const char of id) {
    hash = ((hash << 5) - hash) + char.charCodeAt(0);
  }
  return 34000 + Math.abs(hash % 1000);
}

// Extract ID from socket path (for port calculation)
export function extractIdFromSocketPath(socketPath: string): string {
  const match = socketPath.match(/canvas-(.+)\.sock$/);
  return match ? match[1] : "default";
}

// Socket path (unchanged for backward compatibility)
export function getSocketPath(id: string): string {
  return getTempPath(`canvas-${id}.sock`);
}
```

### 2. IPC Server (`canvas/src/ipc/server.ts`)

Platform-aware server binding:

```typescript
import { isWindows, getPort, extractIdFromSocketPath } from "./types";

export function startIPCServer(socketPath: string, handlers: Handlers) {
  const id = extractIdFromSocketPath(socketPath);

  // Platform-aware listen config
  const listenConfig = isWindows
    ? { hostname: "127.0.0.1", port: getPort(id) }  // TCP on Windows
    : { unix: socketPath };                          // Unix socket elsewhere

  const server = Bun.listen({
    ...listenConfig,
    socket: {
      open(socket) { /* unchanged */ },
      data(socket, data) { /* unchanged */ },
      close(socket) { /* unchanged */ },
      error(socket, error) { /* unchanged */ },
    },
  });

  return server;
}
```

### 3. IPC Client (`canvas/src/ipc/client.ts`)

Platform-aware client connection:

```typescript
import { isWindows, getPort, extractIdFromSocketPath } from "./types";

export async function connectToCanvas(socketPath: string) {
  const id = extractIdFromSocketPath(socketPath);

  // Platform-aware connect config
  const connectConfig = isWindows
    ? { hostname: "127.0.0.1", port: getPort(id) }  // TCP on Windows
    : { unix: socketPath };                          // Unix socket elsewhere

  const socket = await Bun.connect({
    ...connectConfig,
    socket: {
      data(socket, data) { /* unchanged */ },
      open(socket) { /* unchanged */ },
      close() { /* unchanged */ },
      error(socket, error) { /* unchanged */ },
    },
  });

  return socket;
}
```

### 4. Terminal Detection (`canvas/src/terminal.ts`)

Extended detection for Windows terminals:

```typescript
export interface TerminalEnvironment {
  inTmux: boolean;
  inITerm2: boolean;
  inAppleTerminal: boolean;
  inWindowsTerminal: boolean;  // NEW
  inGitBash: boolean;          // NEW
  isWindows: boolean;          // NEW
  terminalType: "tmux" | "iterm2" | "apple-terminal" |
                "windows-terminal" | "git-bash" | "none";
  summary: string;
}

export function detectTerminal(): TerminalEnvironment {
  const isWindows = os.platform() === "win32";

  // Existing detection (unchanged)
  const inTmux = !!process.env.TMUX;
  const inITerm2 = process.env.TERM_PROGRAM === "iTerm.app" ||
                   !!process.env.ITERM_SESSION_ID;
  const inAppleTerminal = process.env.TERM_PROGRAM === "Apple_Terminal";

  // NEW: Windows detection
  const inWindowsTerminal = !!process.env.WT_SESSION ||
                            !!process.env.WT_PROFILE_ID;
  const inGitBash = !!process.env.MSYSTEM;  // MINGW64, MINGW32, MSYS

  // Terminal type priority
  let terminalType = "none";
  if (inTmux) terminalType = "tmux";
  else if (inITerm2) terminalType = "iterm2";
  else if (inAppleTerminal) terminalType = "apple-terminal";
  else if (inWindowsTerminal) terminalType = "windows-terminal";
  else if (inGitBash) terminalType = "git-bash";

  return {
    inTmux, inITerm2, inAppleTerminal,
    inWindowsTerminal, inGitBash, isWindows,
    terminalType, summary
  };
}
```

### 5. Canvas Spawning (`canvas/src/terminal.ts`)

Added Windows spawning methods:

```typescript
export async function spawnCanvas(
  kind: string,
  id: string,
  configJson?: string,
  options?: SpawnOptions,
): Promise<SpawnResult> {
  const env = detectTerminal();

  // Path conversion for Git Bash
  let scriptDir = import.meta.dir.replace(/[/\\]src$/, "");
  if (env.isWindows) {
    scriptDir = toUnixPath(scriptDir);
  }

  // Config file handling
  if (configJson) {
    const configFileWindows = getTempPath(`canvas-config-${id}.json`);
    await Bun.write(configFileWindows, configJson);  // Windows path for Bun
    const configFileForBash = env.isWindows
      ? toUnixPath(configFileWindows)  // Unix path for bash
      : configFileWindows;
    command += ` --config-file '${configFileForBash}'`;
  }

  // Spawning priority (existing unchanged, new added at end)
  if (env.inITerm2) { /* unchanged */ }
  if (env.inTmux) { /* unchanged */ }
  if (env.inAppleTerminal) { /* unchanged */ }

  // NEW: Windows spawners
  if (env.inWindowsTerminal) {
    const result = await spawnWindowsTerminal(command);
    if (result) return { method: "windows-terminal" };
  }
  if (env.inGitBash || env.isWindows) {
    const result = await spawnGitBashWindow(command);
    if (result) return { method: "git-bash-window" };
  }

  throw new Error("No supported terminal detected");
}
```

### 6. CLI Updates (`canvas/src/cli.ts`)

Added `--config-file` option and path conversion:

```typescript
import * as os from "os";

// Unix → Windows path conversion for reading config files
function toWindowsPath(unixPath: string): string {
  if (os.platform() !== "win32") return unixPath;
  const match = unixPath.match(/^\/([a-zA-Z])\/(.*)/);
  if (match) {
    return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, "\\")}`;
  }
  return unixPath;
}

program
  .command("show [kind]")
  .option("--config <json>", "Canvas configuration (JSON)")
  .option("--config-file <path>", "Read config from file")  // NEW
  .action(async (kind, options) => {
    let config;
    if (options.configFile) {
      // Convert Unix path to Windows if needed
      const filePath = toWindowsPath(options.configFile);
      const configContent = await Bun.file(filePath).text();
      config = JSON.parse(configContent);
    } else if (options.config) {
      config = JSON.parse(options.config);
    }
    // ...
  });
```

---

## Bugs Encountered and Solutions

### Bug 1: Ghost Window Problem

**Symptom**: Canvas windows appeared briefly then immediately disappeared.

**Root Cause**: The original Git Bash spawning used `cmd /c start "Canvas" bash -c command` which doesn't work properly in Git Bash environment.

**Investigation Process**:
1. Noticed all canvas types had the same issue
2. Tested with simple `echo` command - same problem
3. Researched Git Bash terminal architecture
4. Discovered `mintty` is the actual terminal emulator

**Solution**: Use `mintty` directly instead of `cmd /c start`:

```typescript
// BEFORE (broken):
spawn("cmd", ["/c", "start", "Canvas", "bash", "-c", command], { shell: true });

// AFTER (works):
spawn("mintty", ["--title", "Canvas", "-e", "bash", "-c", command]);
```

### Bug 2: Path Not Found Errors

**Symptom**: Canvas process couldn't find the run script or config files.

**Root Cause**: `import.meta.dir` returns Windows paths (`C:\Users\...`) but bash commands expect Unix paths (`/c/Users/...`).

**Investigation Process**:
1. Added debug logging to see actual paths
2. Noticed `C:\` prefix in bash command
3. Researched Git Bash path translation

**Solution**: Added `toUnixPath()` function and applied to all paths used in bash commands:

```typescript
function toUnixPath(windowsPath: string): string {
  if (os.platform() !== "win32") return windowsPath;
  return windowsPath
    .replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)
    .replace(/\\/g, "/");
}

// Apply to script directory
if (env.isWindows) {
  scriptDir = toUnixPath(scriptDir);
}
```

### Bug 3: Config File Write Location

**Symptom**: Document canvas with config still showed ghost window, while calendar without config worked.

**Root Cause**: Config file path was converted to Unix style BEFORE `Bun.write()`, but Bun needs native Windows paths for file operations.

**Investigation Process**:
1. Calendar without config worked
2. Document with config failed
3. Added logging around file write
4. Discovered `Bun.write("/c/Users/...")` fails on Windows

**Solution**: Use Windows path for file operations, Unix path only for bash command:

```typescript
// Write with Windows path
const configFileWindows = getTempPath(`canvas-config-${id}.json`);
await Bun.write(configFileWindows, configJson);  // C:\Users\...\config.json

// Pass Unix path to bash
const configFileForBash = env.isWindows
  ? toUnixPath(configFileWindows)  // /c/Users/.../config.json
  : configFileWindows;
command += ` --config-file '${configFileForBash}'`;
```

### Bug 4: Shell Command Substitution Failure

**Symptom**: Document canvas config wasn't being read, showing "No content provided".

**Root Cause**: `$(cat file)` command substitution was being evaluated by the outer shell (mintty's bash) before reaching the inner bash, causing various escaping issues.

**Investigation Process**:
1. Tried single quotes, double quotes, escaping
2. Tried `\$(cat file)` - still didn't work
3. Realized shell nesting makes escaping nearly impossible
4. Decided to eliminate command substitution entirely

**Solution**: Added `--config-file` CLI option to read file directly:

```typescript
// BEFORE (broken due to shell escaping):
command += ` --config "$(cat ${configFile})"`;

// AFTER (no shell escaping needed):
command += ` --config-file '${configFile}'`;
```

### Bug 5: CLI Can't Read Unix-Style Paths

**Symptom**: CLI threw "file not found" when reading config file passed as `/c/Users/...`.

**Root Cause**: Node.js/Bun file APIs on Windows don't understand Unix-style paths from Git Bash.

**Investigation Process**:
1. Config file existed (verified with `cat`)
2. `Bun.file("/c/Users/...")` failed
3. `Bun.file("C:\\Users\\...")` worked

**Solution**: Added `toWindowsPath()` in CLI to convert incoming Unix paths:

```typescript
function toWindowsPath(unixPath: string): string {
  if (os.platform() !== "win32") return unixPath;
  const match = unixPath.match(/^\/([a-zA-Z])\/(.*)/);
  if (match) {
    return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, "\\")}`;
  }
  return unixPath;
}

// In CLI action handler:
const filePath = toWindowsPath(options.configFile);
const content = await Bun.file(filePath).text();
```

### Bug 6: IPC Connection Refused

**Symptom**: `update` command failed with "Connection refused".

**Root Cause**: The `show` command wasn't generating a socket path, so the IPC server wasn't started.

**Investigation Process**:
1. Server logs showed no IPC server started
2. Checked `show` command - no socket path generation
3. `spawn` command worked because it passed socket path

**Solution**: Auto-generate socket path in `show` command:

```typescript
// Added to show command:
import { getSocketPath } from "./ipc/types";

const socketPath = options.socket || getSocketPath(id);
await renderCanvas(kind, id, config, { socketPath, scenario });
```

### Bug 7: Weather Canvas searchQuery Not Working

**Symptom**: Weather canvas opened but showed "No weather data" for cities like Pittsburgh, Cupertino, and New York, even though the same cities worked when tested directly via API.

**Root Cause**: The weather canvas's `searchQuery` config option triggers an async geocoding lookup on component mount, but there appears to be a race condition or initialization timing issue specific to the Windows spawning path. The search would silently fail without displaying results.

**Investigation Process**:
1. Weather worked for Tokyo (first test) but not subsequent cities
2. Verified geocoding API worked via direct curl request:
   ```bash
   curl "https://geocoding-api.open-meteo.com/v1/search?name=Cupertino&count=1"
   # Returned valid coordinates
   ```
3. Tested weather service directly with Bun - worked fine:
   ```typescript
   const results = await weatherService.searchLocations('Cupertino', 1);
   // Returned: [{ name: "Cupertino", latitude: 37.323, ... }]
   ```
4. Issue was isolated to config passing via `searchQuery` in spawned canvas

**Solution**: Bypass the `searchQuery` geocoding by pre-fetching coordinates and passing them directly via the `location` config option:

```typescript
// BEFORE (broken - searchQuery triggers async lookup that fails):
bun run cli.ts spawn weather --config '{"searchQuery":"Cupertino"}'

// AFTER (works - coordinates passed directly):
bun run cli.ts spawn weather --config '{
  "location": {
    "id": 5341145,
    "name": "Cupertino",
    "latitude": 37.323,
    "longitude": -122.03218,
    "elevation": 72,
    "country": "United States",
    "admin1": "California",
    "timezone": "America/Los_Angeles"
  }
}'
```

**Workaround Implementation**: When a user asks "show me weather in [city]", the controller (Claude Code) should:
1. First lookup the city coordinates via the geocoding API
2. Then spawn the weather canvas with the full `location` object

```typescript
// Controller-side workaround
async function showWeather(city: string) {
  // Step 1: Geocode the city
  const response = await fetch(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1`
  );
  const data = await response.json();
  const location = data.results[0];

  // Step 2: Spawn with coordinates (not searchQuery)
  await spawnCanvas("weather", "weather-1", JSON.stringify({ location }));
}
```

**Why This Works**: The `location` config option sets the location directly without requiring async operations during component initialization. The weather data fetch then proceeds normally.

**Status**: This is a workaround, not a fix. The underlying issue with `searchQuery` on Windows may be related to:
- React useEffect timing differences in spawned processes
- Network request timing during component mount
- State initialization race conditions

A proper fix would require debugging the weather canvas component's initialization sequence on Windows.

---

## Testing Strategy

### Manual Testing Checklist

```bash
# 1. Terminal Detection
bun run canvas/src/cli.ts env
# Expected: Shows "In Git Bash: true" or "In Windows Terminal: true"

# 2. Canvas Rendering (no spawn)
bun run canvas/src/cli.ts show calendar
# Expected: Calendar renders in current terminal

# 3. Canvas Spawning
bun run canvas/src/cli.ts spawn calendar
# Expected: New mintty window opens with calendar

# 4. Canvas with Config
bun run canvas/src/cli.ts spawn document --config '{"content":"# Test"}'
# Expected: Document shows "Test" heading

# 5. IPC Communication
# Terminal 1:
bun run canvas/src/cli.ts show calendar --id test1
# Terminal 2:
bun run canvas/src/cli.ts update test1 --config '{"title":"Updated"}'
# Expected: Calendar in Terminal 1 updates

# 6. All Canvas Types
bun run canvas/src/cli.ts spawn calendar
bun run canvas/src/cli.ts spawn document
bun run canvas/src/cli.ts spawn tracker
bun run canvas/src/cli.ts spawn flight
bun run canvas/src/cli.ts spawn weather --config '{"location":{...}}'
bun run canvas/src/cli.ts spawn system
```

### Regression Testing (macOS/Linux)

```bash
# Ensure Unix socket mode still works
bun run canvas/src/cli.ts env      # Should show tmux/iTerm2/etc
bun run canvas/src/cli.ts show calendar
bun run canvas/src/cli.ts spawn calendar
ls /tmp/canvas-*.sock              # Socket files should exist
```

---

## Lessons Learned

### 1. Platform Detection Should Be Centralized

**Do**: Create a single source of truth for platform detection:
```typescript
// ipc/types.ts
export const isWindows = os.platform() === "win32";
```

**Don't**: Scatter `process.platform` checks throughout the codebase.

### 2. Path Conversion Requires Bidirectional Support

When porting Unix apps to Windows via Git Bash, you need BOTH directions:

```
┌─────────────────┐         ┌─────────────────┐
│  Windows Path   │◄──────►│   Unix Path     │
│ C:\Users\file   │         │ /c/Users/file   │
└─────────────────┘         └─────────────────┘
        │                           │
        │                           │
        ▼                           ▼
  File Operations            Bash Commands
  (Bun.write, fs)            (spawn, exec)
```

### 3. Shell Escaping Is a Losing Battle

**Problem**: Passing data through multiple shell layers (spawner → mintty → bash → script) makes escaping nearly impossible.

**Solution**: Use file-based config passing instead of command-line arguments with special characters:

```typescript
// Write config to file
await Bun.write(configFile, JSON.stringify(config));

// Pass file path (simple, no escaping needed)
command += ` --config-file '${configFile}'`;
```

### 4. TCP Sockets Are More Portable Than Unix Sockets

While Unix sockets are elegant, TCP localhost sockets work everywhere:
- Windows (native and Git Bash)
- macOS
- Linux
- WSL
- Containers

For cross-platform IPC, consider TCP as the primary transport.

### 5. Test Each Component in Isolation

When debugging cross-platform issues, isolate each component:

1. **Terminal detection**: Does `env` command show correct terminal?
2. **Canvas rendering**: Does `show` work in current terminal?
3. **Spawning**: Does `spawn` open a new window?
4. **Config passing**: Does config reach the canvas?
5. **IPC**: Can you send updates?

### 6. Environment Variables Reveal Terminal Type

```typescript
// macOS
process.env.TERM_PROGRAM     // "iTerm.app" or "Apple_Terminal"
process.env.ITERM_SESSION_ID // iTerm2 session

// tmux
process.env.TMUX             // tmux socket path

// Windows Terminal
process.env.WT_SESSION       // Windows Terminal session GUID
process.env.WT_PROFILE_ID    // Profile ID

// Git Bash
process.env.MSYSTEM          // "MINGW64", "MINGW32", or "MSYS"
```

### 7. mintty Is Git Bash's Terminal Emulator

Git Bash is not just "bash on Windows" - it's a complete environment:
- `mintty`: Terminal emulator (what you see)
- `bash`: Shell (what interprets commands)
- MSYS2/MinGW: Unix compatibility layer

To spawn a new Git Bash window, use `mintty`, not `cmd /c start bash`.

### 8. Bun.write() Needs Native Paths

Bun (and Node.js) file operations need native OS paths:
- Windows: `C:\Users\file.txt`
- Unix: `/home/user/file.txt`

Git Bash paths (`/c/Users/file.txt`) are NOT native and won't work.

---

## Quick Reference

### Path Conversion

```typescript
// Windows → Unix (for bash commands)
"C:\\Users\\file.txt" → "/c/Users/file.txt"

// Unix → Windows (for file operations)
"/c/Users/file.txt" → "C:\\Users\\file.txt"
```

### Terminal Detection

| Environment | Check |
|------------|-------|
| Git Bash | `process.env.MSYSTEM` |
| Windows Terminal | `process.env.WT_SESSION` |
| iTerm2 | `process.env.ITERM_SESSION_ID` |
| tmux | `process.env.TMUX` |
| Apple Terminal | `process.env.TERM_PROGRAM === "Apple_Terminal"` |

### IPC Configuration

| Platform | Transport | Address |
|----------|-----------|---------|
| Unix/macOS | Unix Socket | `/tmp/canvas-{id}.sock` |
| Windows | TCP Socket | `127.0.0.1:34xxx` |

### Spawning Commands

| Platform | Command |
|----------|---------|
| Git Bash | `mintty --title "Canvas" -e bash -c "command"` |
| Windows Terminal | `wt -w 0 sp -V --size 0.67 bash -c "command"` |
| iTerm2 | AppleScript: `split vertically with same profile` |
| tmux | `tmux split-window -h -p 67 "command"` |
| Apple Terminal | AppleScript: `do script "command"` |

---

## Conclusion

Porting a Unix-based terminal application to Windows via Git Bash requires careful attention to:

1. **IPC Transport**: Unix sockets → TCP sockets
2. **Path Formats**: Bidirectional Windows ↔ Unix conversion
3. **Shell Escaping**: File-based config instead of command substitution
4. **Terminal Control**: mintty instead of cmd.exe
5. **File Operations**: Native paths for Node.js/Bun APIs

The key principle is **additive changes**: keep all existing Unix/macOS code paths working while adding Windows-specific alternatives. Platform detection at the entry points routes to the appropriate implementation.

This approach maintains backward compatibility while enabling full Windows support, and the lessons learned here apply to any similar porting project.
