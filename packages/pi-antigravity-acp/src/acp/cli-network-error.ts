import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// agy acp logs model-config failures to a per-process file, not stderr or the
// session/new response. Only trust evidence from this launch and conversation.
export function cliSessionNetworkError(sessionId: string, startedAt: number): string | undefined {
	const directory = path.join(os.homedir(), ".gemini", "antigravity-cli", "log");
	if (!/^[0-9a-f-]{36}$/iu.test(sessionId)) return;
	try {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true }).reverse()) {
			if (!entry.isFile() || !/^acp-server-\d{8}_\d{6}-\d+\.log$/u.test(entry.name)) continue;
			const file = path.join(directory, entry.name);
			const { birthtimeMs, size } = fs.statSync(file);
			if (birthtimeMs < startedAt) continue;
			const fd = fs.openSync(file, "r");
			try {
				const tail = Buffer.alloc(Math.min(size, 64 * 1024));
				const n = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
				const log = tail.toString("utf8", 0, n).replaceAll("\r\n", "\n");
				const marker = `Starting conversation update stream for ${sessionId}\n`;
				const index = log.lastIndexOf(marker);
				if (index < 0) continue;
				const lines = log.slice(index + marker.length).split("\n");
				for (const line of lines) {
					if (line.includes("ACP Request received: session/")) break;
					if (!line.includes("] failed to get model config:")) continue;
					const reason =
						/\b(connection refused|connection reset by peer|no such host|network is unreachable|no route to host|i\/o timeout|TLS handshake timeout|context deadline exceeded)\b/iu.exec(
							line,
						)?.[1];
					if (!reason) continue;
					// Do not forward raw request URLs, credentials, or arbitrary log text.
					const endpoint = /\bdial tcp (\[?[\da-f:.]+\]?:\d+):/iu.exec(line)?.[1];
					const target = line.includes("proxyconnect tcp:") ? "proxy" : "server";
					return `Antigravity network error loading model configuration: ${target}${endpoint ? ` ${endpoint}` : ""}: ${reason}. Check the connection and retry.`;
				}
			} finally {
				fs.closeSync(fd);
			}
		}
	} catch {
		// Missing or unreadable CLI diagnostics are not evidence of a network error.
	}
	return undefined;
}
