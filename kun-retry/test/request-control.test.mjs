import assert from "node:assert/strict";
import { test } from "node:test";
import { abortRequest, canAbortRequest, registerRequest } from "../../shared/request-control.ts";

function request(parent = new AbortController()) {
	const child = new AbortController();
	let aborts = 0;
	return {
		parent, child,
		control: { parentSignal: parent.signal, signal: child.signal, abort() { aborts++; child.abort(); } },
		aborts: () => aborts,
	};
}

test("only the registered child is aborted; the parent and a fresh request stay usable", () => {
	const manager = {}, first = request();
	const cleanup = registerRequest(manager, first.control);
	assert.equal(canAbortRequest(manager, first.parent.signal), true);
	assert.equal(abortRequest(manager), "direct");
	assert.equal(first.child.signal.aborted, true);
	assert.equal(first.parent.signal.aborted, false);
	assert.equal(first.aborts(), 1);
	assert.equal(canAbortRequest(manager), false);
	assert.equal(abortRequest(manager), "unavailable");
	cleanup();
	const next = request(first.parent);
	const dispose = registerRequest(manager, next.control);
	assert.notEqual(next.child.signal, first.child.signal);
	assert.equal(next.child.signal.aborted, false);
	assert.equal(canAbortRequest(manager, first.parent.signal), true);
	assert.equal(abortRequest(manager), "direct");
	assert.equal(first.parent.signal.aborted, false);
	dispose();
	assert.equal(canAbortRequest(manager), false);
});

test("unknown managers, wrong parents and missing child isolation fail closed", () => {
	assert.equal(canAbortRequest(), false);
	assert.equal(abortRequest(), "unavailable");
	assert.equal(abortRequest({}), "unavailable");
	const manager = {}, probe = request();
	const cleanup = registerRequest(manager, probe.control);
	assert.equal(canAbortRequest(manager, new AbortController().signal), false);
	cleanup();
	const dispose = registerRequest(manager, { ...probe.control, signal: probe.parent.signal });
	assert.equal(canAbortRequest(manager), false);
	assert.equal(abortRequest(manager), "unavailable");
	assert.equal(probe.aborts(), 0);
	dispose();
});

test("user cancellation before a watchdog dispatch always wins", () => {
	const manager = {}, probe = request();
	const cleanup = registerRequest(manager, probe.control);
	assert.equal(canAbortRequest(manager), true);
	probe.parent.abort(new Error("Escape"));
	assert.equal(canAbortRequest(manager), false);
	assert.equal(abortRequest(manager), "unavailable");
	assert.equal(probe.aborts(), 0);
	assert.equal(probe.child.signal.aborted, false, "parent propagation belongs to the bridge");
	cleanup();
});

test("user cancellation during synchronous child abort suppresses the direct marker", () => {
	const manager = {}, probe = request();
	probe.child.signal.addEventListener("abort", () => probe.parent.abort());
	const cleanup = registerRequest(manager, probe.control);
	assert.equal(abortRequest(manager), "unavailable");
	assert.equal(probe.parent.signal.aborted, true);
	assert.equal(probe.child.signal.aborted, true);
	cleanup();
});

test("concurrent sessions use manager identity, never textual session IDs", () => {
	const a = { getSessionId: () => "same" }, b = { getSessionId: () => "same" };
	const first = request(), second = request();
	const cleanupA = registerRequest(a, first.control), cleanupB = registerRequest(b, second.control);
	assert.equal(abortRequest(a), "direct");
	assert.equal(second.aborts(), 0);
	assert.equal(second.child.signal.aborted, false);
	assert.equal(canAbortRequest(b), true);
	cleanupA(); cleanupB();
});

test("overlapping registrations refuse to guess, including a cancelled but uncleaned request", () => {
	const manager = {}, a = request(), b = request();
	const cleanupA = registerRequest(manager, a.control), cleanupB = registerRequest(manager, b.control);
	assert.equal(canAbortRequest(manager, a.parent.signal), false);
	assert.equal(abortRequest(manager), "unavailable");
	a.child.abort();
	assert.equal(abortRequest(manager), "unavailable");
	assert.equal(b.aborts(), 0);
	cleanupA();
	assert.equal(canAbortRequest(manager, b.parent.signal), true);
	assert.equal(abortRequest(manager), "direct");
	cleanupB();
});

test("each registration has its own token, including duplicate handle objects", () => {
	const manager = {}, probe = request();
	const first = registerRequest(manager, probe.control), second = registerRequest(manager, probe.control);
	assert.equal(abortRequest(manager), "unavailable");
	first(); first();
	assert.equal(canAbortRequest(manager), true);
	assert.equal(abortRequest(manager), "direct");
	second();
});

test("late cleanup cannot delete a replacement request or replacement set", () => {
	const manager = {}, old = request(), next = request();
	const stale = registerRequest(manager, old.control);
	stale();
	const cleanup = registerRequest(manager, next.control);
	stale();
	assert.equal(canAbortRequest(manager, next.parent.signal), true);
	assert.equal(abortRequest(manager), "direct");
	cleanup();
});

test("module reloads share the global WeakMap and preserve cleanup ownership", async () => {
	const reloaded = await import(`../../shared/request-control.ts?reload=${Date.now()}`);
	assert.ok(globalThis[Symbol.for("pi.requestControl")] instanceof WeakMap);
	const manager = {}, probe = request();
	const cleanup = registerRequest(manager, probe.control);
	assert.equal(reloaded.canAbortRequest(manager, probe.parent.signal), true);
	assert.equal(reloaded.abortRequest(manager), "direct");
	cleanup();
	assert.equal(reloaded.canAbortRequest(manager), false);
});

test("reentrant abort cannot dispatch the same handle twice", () => {
	const manager = {}, probe = request();
	let nested;
	const cleanup = registerRequest(manager, {
		...probe.control,
		abort() { nested = abortRequest(manager); probe.control.abort(); },
	});
	assert.equal(abortRequest(manager), "direct");
	assert.equal(nested, "unavailable");
	assert.equal(probe.aborts(), 1);
	cleanup();
});

test("synchronous completion cleanup never unregisters a replacement", () => {
	const manager = {}, old = request(), fresh = request();
	let cleanupFresh;
	const cleanupOld = registerRequest(manager, {
		...old.control,
		abort() { old.control.abort(); cleanupOld(); cleanupFresh = registerRequest(manager, fresh.control); },
	});
	assert.equal(abortRequest(manager), "direct");
	cleanupOld();
	assert.equal(canAbortRequest(manager, fresh.parent.signal), true);
	assert.equal(fresh.child.signal.aborted, false);
	cleanupFresh();
});

test("a no-op abort cannot fabricate a direct marker and throwing handles propagate failure", () => {
	const manager = {}, probe = request();
	const cleanup = registerRequest(manager, { ...probe.control, abort() {} });
	assert.equal(abortRequest(manager), "unavailable");
	cleanup();
	const dispose = registerRequest(manager, { ...probe.control, abort() { throw new Error("transport failure"); } });
	assert.throws(() => abortRequest(manager), /transport failure/);
	assert.equal(canAbortRequest(manager), true, "failed dispatch releases its reentrancy guard");
	dispose();
});
