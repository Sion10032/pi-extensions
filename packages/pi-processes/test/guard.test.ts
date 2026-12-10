/**
 * The background guard: which `bash` commands are steered to the `proc` tool.
 *
 * Each case is a literal command string, so this table doubles as the contract
 * Task 21's tool-call hook relies on. The empty results matter as much as the
 * reasons: a false positive would block ordinary builds, greps and commits.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { backgroundReason } from "../src/guard.ts";

/** Commands that would outlive the turn, with the pattern the reason names. */
const blocked: Array<[string, string]> = [
	["nohup pnpm dev", "nohup"],
	["setsid npm run dev", "setsid"],
	["disown %1", "disown"],
	["npm run dev", "npm run dev"],
	["pnpm dev --host", "pnpm dev"],
	["yarn dev", "yarn dev"],
	["vite", "vite"],
	["vite --host 0.0.0.0", "vite"],
	["next dev", "next dev"],
	["astro dev", "astro dev"],
	["uvicorn app:app --reload", "uvicorn"],
	["flask run", "flask run"],
	["python -m http.server", "python -m http.server"],
	["python3 -m http.server 8000", "python -m http.server"],
	["docker compose up", "docker compose up"],
	["tail -f log.txt", "tail -f"],
	["watch -n1 ls", "watch"],
	["cd app && npm run dev", "npm run dev"],
	["FOO=bar nohup serve", "nohup"],
	["env NODE_ENV=development pnpm dev", "pnpm dev"],
	["ls | tail -f log.txt", "tail -f"],
	["echo hi; uvicorn app:app", "uvicorn"],
	["curl localhost || npm run dev", "npm run dev"],
	["npm test\nnpm run dev", "npm run dev"],
	// A trailing `&` is the classic leak: the dev server is still the command.
	["npm run dev &", "npm run dev"],
	["npm run dev > /tmp/dev.log 2>&1 &", "npm run dev"],
];

/** Commands that must keep working, because they never leak a process. */
const allowed = [
	"npm run build",
	"npm test",
	"sleep 1 & curl localhost",
	"cmd1 && cmd2",
	'echo "npm run dev"',
	"vite build",
	"docker compose config",
	"tail -n 5 log.txt",
	"timeout 10 npm run dev",
	'grep -r "nohup" .',
	"grep -rn 'vite' src",
	"cat <<'EOF'\nnpm run dev\nEOF",
	"cat <<EOF\nnohup pnpm dev\nEOF",
	'git commit -m "stop nohup and vite leaks"',
	"watchman watch-project .",
	"npm run devtools",
	"vitex --host",
	"pnpm install",
	"",
	"   ",
];

test("blocked commands name the matched pattern", () => {
	for (const [command, pattern] of blocked) {
		const reason = backgroundReason(command);
		assert.ok(reason, `expected ${JSON.stringify(command)} to be blocked`);
		assert.ok(reason.startsWith("Use the proc tool instead:"), reason);
		assert.ok(reason.includes(`"${pattern}"`), `${command} -> ${reason}`);
	}
});

test("the reason for nohup is the documented wording", () => {
	assert.equal(backgroundReason("nohup pnpm dev"),
		'Use the proc tool instead: "nohup" keeps a process after the turn'
		+ ' — proc start name="web" command="…" keeps it visible and stoppable.');
});

test("ordinary commands pass", () => {
	for (const command of allowed) {
		assert.equal(backgroundReason(command), undefined, `expected ${JSON.stringify(command)} to pass`);
	}
});

test("a lone & never blocks on its own", () => {
	assert.equal(backgroundReason("make &"), undefined);
	assert.equal(backgroundReason("sleep 30 &"), undefined);
});

test("substring matches do not block", () => {
	assert.equal(backgroundReason("npm run dev:watch"), undefined);
	assert.equal(backgroundReason("echo nohup"), undefined);
	assert.equal(backgroundReason("printf 'vite'"), undefined);
	assert.equal(backgroundReason("rg uvicorn"), undefined);
});
