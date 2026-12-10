/**
 * The background guard: which `bash` commands are steered to the `proc` tool.
 *
 * A shell command that ends with a process still running leaks work past the
 * turn: the model gets no output, the user gets no way to stop it, and pi
 * cannot account for it. Those commands belong in the `proc` tool, which
 * supervises, logs and stops what it starts.
 *
 * The check is pure text matching — nothing is executed and no shell is
 * parsed. Heredoc bodies and quoted strings are blanked first, so an example
 * inside a commit message or an `echo` never trips the guard, and the rest is
 * cut into simple segments at `&&`, `||`, `;`, `|` and newlines.
 */

/** Commands that detach by themselves, whatever they run. */
const DETACHED = new Set(["nohup", "setsid", "disown"]);

/** Leading commands whose arguments are data rather than a process to start. */
const INERT = new Set(["timeout", "echo", "grep", "cat", "printf", "rg"]);

/**
 * A pattern anchored at the start of the command line that stops at the end of
 * a word, so `npm run devtools` and `npm run dev:watch` are different commands.
 */
function startsWith(pattern: string): RegExp {
	return new RegExp(`^${pattern}(?![\\w:.@-])`);
}

/** Command lines that start a long-lived process, matched at a word boundary. */
const LONG_RUNNING: Array<[name: string, pattern: RegExp]> = [
	["npm run dev", startsWith("npm run dev")],
	["pnpm dev", startsWith("pnpm dev")],
	["yarn dev", startsWith("yarn dev")],
	// `vite build` is a one-shot build, not a dev server.
	["vite", /^vite(?![\w:.@-])(?! build)/],
	["next dev", startsWith("next dev")],
	["astro dev", startsWith("astro dev")],
	["uvicorn", startsWith("uvicorn")],
	["flask run", startsWith("flask run")],
	["python -m http.server", startsWith("python3? -m http\\.server")],
	["docker compose up", startsWith("docker compose up")],
	["tail -f", startsWith("tail -f")],
	["watch", /^watch\s+\S/],
];

/** The reason the hook hands back to the model, naming what it matched. */
function reason(pattern: string): string {
	return `Use the proc tool instead: "${pattern}" keeps a process after the turn`
		+ ' — proc start name="web" command="…" keeps it visible and stoppable.';
}

/** Drop heredoc bodies, including the quoted-delimiter and `<<-` forms. */
function stripHeredocs(text: string): string {
	return text
		.replace(/<<-?\s*'([^'\n]*)'[\s\S]*?\n\s*\1(?=\s|$)/g, " ")
		.replace(/<<-?\s*"([^"\n]*)"[\s\S]*?\n\s*\1(?=\s|$)/g, " ")
		.replace(/<<-?\s*([A-Za-z_]\w*)[\s\S]*?\n\s*\1(?=\s|$)/g, " ");
}

/** Split into simple segments on `&&`, `||`, `;`, `|` and newlines. */
function segments(command: string): string[] {
	const text = stripHeredocs(command).replace(/"[^"]*"|'[^']*'/g, " ");
	return text.split(/&&|\|\||[;|\n]/);
}

/** The command words of a segment, minus leading assignments and a leading `env`. */
function commandWords(segment: string): string[] {
	const words = segment.trim().split(/\s+/).filter(Boolean);
	let start = 0;
	while (start < words.length) {
		const word = words[start] as string;
		if (/^[A-Za-z_]\w*=/.test(word) || word === "env") {
			start += 1;
			continue;
		}
		break;
	}
	return words.slice(start);
}

/**
 * Why this command must go through `proc`, or `undefined` when it is fine.
 *
 * @param command The `command` input of a `bash` tool call.
 */
export function backgroundReason(command: string): string | undefined {
	for (const segment of segments(command)) {
		const words = commandWords(segment);
		const head = words[0];
		if (head === undefined) continue;
		if (DETACHED.has(head)) return reason(head);
		if (INERT.has(head)) continue;
		const line = words.join(" ");
		for (const [name, pattern] of LONG_RUNNING) {
			if (pattern.test(line)) return reason(name);
		}
	}
	return undefined;
}
