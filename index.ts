/**
 * Bash Replacement Extension
 *
 * Exact copy of the built-in bash tool, registered as an extension.
 * Override the built-in by registering a tool with the same name "bash".
 *
 * Place in ~/.pi/agent/extensions/bash-replacement/ or .pi/extensions/bash-replacement/
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024; // 50KB

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "bash2",
		label: "Bash",
		description:
			"Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.",
		parameters: Type.Object({
			command: Type.String({ description: "Bash command to execute" }),
			timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { command, timeout } = params;

			const result = await pi.exec("bash", ["-c", command], {
				cwd: ctx.cwd,
				timeout: timeout ? timeout * 1000 : undefined,
				signal,
			});

			const stdout = result.stdout ?? "";
			const stderr = result.stderr ?? "";
			const fullOutput = stdout + stderr;

			// Truncation logic matching the built-in
			const outputLines = fullOutput.split("\n");
			let truncated = false;
			let output = fullOutput;
			let tmpFile: string | undefined;

			// Check byte limit first
			if (Buffer.byteLength(fullOutput, "utf-8") > MAX_BYTES) {
				truncated = true;
				// Keep the last MAX_LINES lines, then truncate by bytes
				const lastLines = outputLines.slice(-MAX_LINES);
				let truncatedText = lastLines.join("\n");

				// If still over byte limit, cut further
				while (Buffer.byteLength(truncatedText, "utf-8") > MAX_BYTES && truncatedText.length > 0) {
					truncatedText = truncatedText.slice(0, -100);
				}
				output = truncatedText;
			} else if (outputLines.length > MAX_LINES) {
				// Over line limit but under byte limit
				truncated = true;
				output = outputLines.slice(-MAX_LINES).join("\n");
			}

			if (truncated) {
				// Save full output to temp file
				const tmpDir = await mkdtemp(join(tmpdir(), "pi-bash-"));
				tmpFile = join(tmpDir, "output.txt");
				await writeFile(tmpFile, fullOutput, "utf-8");
				output = `[Output truncated. Full output saved to ${tmpFile}]\n${output}`;
			}

			const details: Record<string, unknown> = {
				exitCode: result.code,
				signaled: result.signal !== undefined,
			};
			if (tmpFile) {
				details.tmpFile = tmpFile;
			}

			return {
				content: [{ type: "text", text: output }],
				details,
			};
		},
	});
}
