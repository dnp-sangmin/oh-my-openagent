// Measurement-only engine extension: load with `-e lagprobe-ext.js` and LAG_OUT=<file>.
// A 20 ms timer measures how late the event loop runs it. One row per agent run:
// the longest stall and the number of stalls over 100 ms. It registers no context or
// provider hook, so it does not change which path the engine takes for a request.
// A process that starts with an existing file (a reopened session) appends to it.
export default function lagProbe(pi) {
	const fs = process.getBuiltinModule("node:fs");
	const out = process.env.LAG_OUT;
	if (!out) return;
	const tickMs = 20;
	const rows = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : [];
	let last = performance.now();
	let maxLagMs = 0;
	let over100 = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		const lag = now - last - tickMs;
		if (lag > maxLagMs) maxLagMs = lag;
		if (lag > 100) over100 += 1;
		last = now;
	}, tickMs);
	timer.unref?.();
	pi.on("agent_end", () => {
		rows.push({ maxLagMs: Math.round(maxLagMs), over100 });
		maxLagMs = 0;
		over100 = 0;
		fs.writeFileSync(out, JSON.stringify(rows));
	});
}
