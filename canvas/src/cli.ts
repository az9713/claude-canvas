#!/usr/bin/env bun
import { program } from "commander";
import * as os from "os";
import { detectTerminal, spawnCanvas } from "./terminal";
import { getSocketPath } from "./ipc/types";

// Set window title via ANSI escape codes
function setWindowTitle(title: string) {
  process.stdout.write(`\x1b]0;${title}\x07`);
}

// Convert Unix-style path back to Windows path
// e.g., /c/Users/foo -> C:\Users\foo
function toWindowsPath(unixPath: string): string {
  if (os.platform() !== "win32") return unixPath;
  // Check if it's a Unix-style path like /c/Users/...
  const match = unixPath.match(/^\/([a-zA-Z])\/(.*)/);
  if (match) {
    return `${match[1].toUpperCase()}:\\${match[2].replace(/\//g, "\\")}`;
  }
  return unixPath;
}

program
  .name("claude-canvas")
  .description("Interactive terminal canvases for Claude")
  .version("1.0.0");

program
  .command("show [kind]")
  .description("Show a canvas in the current terminal")
  .option("--id <id>", "Canvas ID")
  .option("--config <json>", "Canvas configuration (JSON)")
  .option("--config-file <path>", "Read canvas configuration from JSON file")
  .option("--socket <path>", "Unix socket path for IPC")
  .option("--scenario <name>", "Scenario name (e.g., display, meeting-picker)")
  .action(async (kind = "demo", options) => {
    const id = options.id || `${kind}-1`;
    // Support both --config (inline JSON) and --config-file (read from file)
    let config;
    if (options.configFile) {
      // Convert Unix-style path to Windows path if needed
      const filePath = toWindowsPath(options.configFile);
      const configContent = await Bun.file(filePath).text();
      config = JSON.parse(configContent);
    } else if (options.config) {
      config = JSON.parse(options.config);
    }
    // Auto-generate socket path from ID if not provided (enables IPC by default)
    const socketPath = options.socket || getSocketPath(id);
    const scenario = options.scenario || "display";

    // Set window title
    setWindowTitle(`canvas: ${kind}`);

    // Dynamically import and render the canvas
    const { renderCanvas } = await import("./canvases");
    await renderCanvas(kind, id, config, { socketPath, scenario });
  });

program
  .command("spawn [kind]")
  .description("Spawn a canvas in a new terminal window")
  .option("--id <id>", "Canvas ID")
  .option("--config <json>", "Canvas configuration (JSON)")
  .option("--socket <path>", "Unix socket path for IPC")
  .option("--scenario <name>", "Scenario name (e.g., display, meeting-picker)")
  .action(async (kind = "demo", options) => {
    const id = options.id || `${kind}-1`;
    const result = await spawnCanvas(kind, id, options.config, {
      socketPath: options.socket,
      scenario: options.scenario,
    });
    console.log(`Spawned ${kind} canvas '${id}' via ${result.method}`);
  });

program
  .command("env")
  .description("Show detected terminal environment")
  .action(() => {
    const env = detectTerminal();
    console.log("Terminal Environment:");
    console.log(`  In tmux: ${env.inTmux}`);
    console.log(`  In iTerm2: ${env.inITerm2}`);
    console.log(`  In Apple Terminal: ${env.inAppleTerminal}`);
    console.log(`  In Windows Terminal: ${env.inWindowsTerminal}`);
    console.log(`  In Git Bash: ${env.inGitBash}`);
    console.log(`  Platform: ${env.isWindows ? "Windows" : "Unix/macOS"}`);
    console.log(`  Terminal type: ${env.terminalType}`);
    console.log(`\nSummary: ${env.summary}`);

    if (env.terminalType === "apple-terminal") {
      console.log(
        "\n📺 Apple Terminal detected - canvas will open in a new window.",
      );
      console.log(
        "   The window will be positioned on the right side of your screen.",
      );
    } else if (env.terminalType === "windows-terminal") {
      console.log(
        "\n📺 Windows Terminal detected - canvas will open in a split pane.",
      );
    } else if (env.terminalType === "git-bash") {
      console.log(
        "\n📺 Git Bash detected - canvas will open in a new window.",
      );
    } else if (env.terminalType === "none") {
      console.log("\n⚠️  No supported terminal detected.");
      console.log("   Supported: iTerm2, tmux, Apple Terminal, Windows Terminal, Git Bash");
    }
  });

program
  .command("update <id>")
  .description("Send updated config to a running canvas via IPC")
  .option("--config <json>", "New canvas configuration (JSON)")
  .action(async (id: string, options) => {
    const { getSocketPath, isWindows, getPort } = await import("./ipc/types");
    const socketPath = getSocketPath(id);
    const config = options.config ? JSON.parse(options.config) : {};

    // Platform-aware connect config
    const connectConfig = isWindows
      ? { hostname: "127.0.0.1", port: getPort(id) }
      : { unix: socketPath };

    try {
      const socket = await Bun.connect({
        ...connectConfig,
        socket: {
          data(socket, data) {
            // Ignore responses
          },
          open(socket) {
            const msg = JSON.stringify({ type: "update", config });
            socket.write(msg + "\n");
            socket.end();
          },
          close() {},
          error(socket, error) {
            console.error("Socket error:", error);
          },
        },
      });
      console.log(`Sent update to canvas '${id}'`);
    } catch (err) {
      console.error(`Failed to connect to canvas '${id}':`, err);
    }
  });

// Helper function to send a request to canvas and get response
async function sendCanvasRequest(
  socketPath: string,
  requestType: string,
  expectedResponseType: string,
  timeoutMs: number = 2000,
): Promise<string> {
  const { isWindows, getPort, extractIdFromSocketPath } = await import(
    "./ipc/types"
  );
  let resolved = false;

  // Platform-aware connect config
  const id = extractIdFromSocketPath(socketPath);
  const connectConfig = isWindows
    ? { hostname: "127.0.0.1", port: getPort(id) }
    : { unix: socketPath };

  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(new Error("Timeout waiting for response"));
      }
    }, timeoutMs);

    Bun.connect({
      ...connectConfig,
      socket: {
        data(socket, data) {
          if (resolved) return;
          clearTimeout(timeout);
          resolved = true;
          const response = JSON.parse(data.toString().trim());
          if (response.type === expectedResponseType) {
            resolve(JSON.stringify(response.data));
          } else {
            resolve(JSON.stringify(null));
          }
          socket.end();
        },
        open(socket) {
          const msg = JSON.stringify({ type: requestType });
          socket.write(msg + "\n");
        },
        close() {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            resolve(JSON.stringify(null));
          }
        },
        error(socket, error) {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            reject(error);
          }
        },
      },
    });
  });
}

program
  .command("selection <id>")
  .description("Get the current selection from a running document canvas")
  .action(async (id: string) => {
    const { getSocketPath } = await import("./ipc/types");
    const socketPath = getSocketPath(id);

    try {
      const result = await sendCanvasRequest(
        socketPath,
        "getSelection",
        "selection",
      );
      console.log(result);
    } catch (err) {
      console.error(`Failed to get selection from canvas '${id}':`, err);
      process.exit(1);
    }
  });

program
  .command("content <id>")
  .description("Get the current content from a running document canvas")
  .action(async (id: string) => {
    const { getSocketPath } = await import("./ipc/types");
    const socketPath = getSocketPath(id);

    try {
      const result = await sendCanvasRequest(
        socketPath,
        "getContent",
        "content",
      );
      console.log(result);
    } catch (err) {
      console.error(`Failed to get content from canvas '${id}':`, err);
      process.exit(1);
    }
  });

program.parse();
