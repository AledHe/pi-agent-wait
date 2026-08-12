import test from "node:test";
import assert from "node:assert/strict";
import {
  BG_REQUEST_CHANNEL,
  BG_RESPONSE_CHANNEL,
  BG_RESPONSE_SCHEMA,
  BG_TERMINAL_CHANNEL,
  BG_TERMINAL_SCHEMA,
} from "../build-test/src/protocol.js";
import {
  BackgroundTaskWaitRuntime,
  WaitBudget,
  boundedSleep,
} from "../build-test/src/runtime.js";

class FakeEventBus {
  handlers = new Map();

  on(channel, handler) {
    const set = this.handlers.get(channel) ?? new Set();
    set.add(handler);
    this.handlers.set(channel, set);
    return () => set.delete(handler);
  }

  emit(channel, data) {
    for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(data);
  }
}

function task(overrides = {}) {
  return {
    id: "b12ab34c",
    name: "test",
    command: "npm test",
    status: "running",
    outputPath: ".pi/tasks/test.output",
    cwd: "/repo",
    startTime: Date.now(),
    bytesWritten: 0,
    isAgent: false,
    notified: false,
    notifyOnCompletion: true,
    triggerOnCompletion: false,
    ...overrides,
  };
}

function respondToStatus(bus, snapshot) {
  return bus.on(BG_REQUEST_CHANNEL, (data) => {
    if (data.operation !== "status") return;
    queueMicrotask(() => {
      bus.emit(BG_RESPONSE_CHANNEL, {
        schema_version: BG_RESPONSE_SCHEMA,
        request_id: data.request_id,
        operation: "status",
        ok: true,
        result: snapshot,
      });
    });
  });
}

test("returns immediately when status is already terminal", async () => {
  const bus = new FakeEventBus();
  const done = task({ status: "completed", exitCode: 0, endTime: Date.now() });
  respondToStatus(bus, done);
  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();

  const result = await runtime.waitForTask(done.id, 100);
  assert.equal(result.outcome, "terminal");
  assert.equal(result.task.status, "completed");
  runtime.stop();
});

test("waits for terminal event without polling", async () => {
  const bus = new FakeEventBus();
  const running = task();
  respondToStatus(bus, running);
  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();

  const promise = runtime.waitForTask(running.id, 200);
  setTimeout(() => {
    bus.emit(BG_TERMINAL_CHANNEL, {
      schema_version: BG_TERMINAL_SCHEMA,
      task: { ...running, status: "completed", exitCode: 0, endTime: Date.now() },
    });
  }, 10);

  const result = await promise;
  assert.equal(result.outcome, "terminal");
  assert.equal(result.task.exitCode, 0);
  runtime.stop();
});

test("closes status-to-waiter race via terminal cache", async () => {
  const bus = new FakeEventBus();
  const running = task();
  bus.on(BG_REQUEST_CHANNEL, (data) => {
    if (data.operation !== "status") return;
    bus.emit(BG_RESPONSE_CHANNEL, {
      schema_version: BG_RESPONSE_SCHEMA,
      request_id: data.request_id,
      operation: "status",
      ok: true,
      result: running,
    });
    bus.emit(BG_TERMINAL_CHANNEL, {
      schema_version: BG_TERMINAL_SCHEMA,
      task: { ...running, status: "completed", exitCode: 0 },
    });
  });

  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();
  const result = await runtime.waitForTask(running.id, 100);
  assert.equal(result.outcome, "terminal");
  runtime.stop();
});

test("returns bounded timeout while task remains running", async () => {
  const bus = new FakeEventBus();
  const running = task();
  respondToStatus(bus, running);
  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();

  const result = await runtime.waitForTask(running.id, 15);
  assert.equal(result.outcome, "timeout");
  runtime.stop();
});



test("task timeout budget includes the initial status lookup", async () => {
  const bus = new FakeEventBus();
  const running = task();
  bus.on(BG_REQUEST_CHANNEL, (data) => {
    if (data.operation !== "status") return;
    setTimeout(() => {
      bus.emit(BG_RESPONSE_CHANNEL, {
        schema_version: BG_RESPONSE_SCHEMA,
        request_id: data.request_id,
        operation: "status",
        ok: true,
        result: running,
      });
    }, 12);
  });

  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();
  const started = Date.now();
  const result = await runtime.waitForTask(running.id, 20);
  const elapsed = Date.now() - started;
  assert.equal(result.outcome, "timeout");
  // Slack must absorb ~15.6ms timer-tick quantization: on low-resolution
  // timers the 12ms lookup fires at one tick and the remaining budget at the
  // next, landing the total at ~31ms even though the budget is enforced.
  assert.ok(elapsed < 45, `elapsed ${elapsed}ms exceeded bounded wait by too much`);
  runtime.stop();
});

test("abort cancels a task wait", async () => {
  const bus = new FakeEventBus();
  const running = task();
  respondToStatus(bus, running);
  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();
  const controller = new AbortController();

  const promise = runtime.waitForTask(running.id, 500, controller.signal);
  setTimeout(() => controller.abort(), 10);
  const result = await promise;
  assert.equal(result.outcome, "cancelled");
  runtime.stop();
});

test("missing pi-background-tasks service produces actionable error", async () => {
  const bus = new FakeEventBus();
  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 10 });
  runtime.start();

  await assert.rejects(runtime.status("deadbeef"), /Ensure pi-background-tasks is installed/);
  runtime.stop();
});

test("boundedSleep is abortable", async () => {
  const controller = new AbortController();
  const promise = boundedSleep(200, controller.signal);
  setTimeout(() => controller.abort(), 5);
  assert.equal(await promise, "cancelled");
});

test("WaitBudget clamps and charges actual time", () => {
  const budget = new WaitBudget(100);
  assert.equal(budget.clamp(80), 80);
  budget.charge(30);
  assert.equal(budget.remaining, 70);
  assert.equal(budget.clamp(1000), 70);
  budget.charge(70);
  assert.throws(() => budget.clamp(1), /exhausted/);
});

test("does not miss abort between status response and terminal registration", async () => {
  const bus = new FakeEventBus();
  const running = task();
  const controller = new AbortController();
  bus.on(BG_REQUEST_CHANNEL, (data) => {
    if (data.operation !== "status") return;
    bus.emit(BG_RESPONSE_CHANNEL, {
      schema_version: BG_RESPONSE_SCHEMA,
      request_id: data.request_id,
      operation: "status",
      ok: true,
      result: running,
    });
    controller.abort();
  });

  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();
  const result = await runtime.waitForTask(running.id, 500, controller.signal);
  assert.equal(result.outcome, "cancelled");
  runtime.stop();
});

test("runtime stop cancels active task wait", async () => {
  const bus = new FakeEventBus();
  const running = task();
  respondToStatus(bus, running);
  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();

  const promise = runtime.waitForTask(running.id, 500);
  setTimeout(() => runtime.stop(), 10);
  const result = await promise;
  assert.equal(result.outcome, "cancelled");
});


test("terminal observer fires once and deduplicates retried terminal publications", async () => {
  const bus = new FakeEventBus();
  const running = task();
  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();

  let calls = 0;
  let observed;
  runtime.observeTerminal(running.id, (snapshot) => {
    calls += 1;
    observed = snapshot;
  });

  const terminal = { ...running, status: "completed", exitCode: 0, endTime: Date.now() };
  bus.emit(BG_TERMINAL_CHANNEL, {
    schema_version: BG_TERMINAL_SCHEMA,
    task: terminal,
  });
  bus.emit(BG_TERMINAL_CHANNEL, {
    schema_version: BG_TERMINAL_SCHEMA,
    task: terminal,
  });

  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(observed.status, "completed");

  let cachedCalls = 0;
  runtime.observeTerminal(running.id, () => {
    cachedCalls += 1;
  });
  await Promise.resolve();
  assert.equal(cachedCalls, 1);
  runtime.stop();
});

import { WaitUiCoordinator } from "../build-test/src/wait-ui.js";
import { WakeCoordinator } from "../build-test/src/wake-coordinator.js";

function fakeUiContext(hasUI = true) {
  const widgets = [];
  const statuses = [];
  return {
    ctx: {
      hasUI,
      ui: {
        setWidget(key, lines, options) {
          widgets.push({ key, lines, options });
        },
        setStatus(key, text) {
          statuses.push({ key, text });
        },
      },
    },
    widgets,
    statuses,
  };
}

test("aggregated wait UI uses one widget/status surface for multiple waits", () => {
  const fake = fakeUiContext(true);
  const ui = new WaitUiCoordinator();
  const first = ui.start(fake.ctx, {
    key: "wait-1",
    kind: "background-task",
    mode: "block",
    phase: "foreground",
    title: "npm test (b12ab34c)",
    detail: "waiting for terminal event",
    startedAt: Date.now() - 5_000,
    totalMs: 60_000,
  });
  const second = ui.start(fake.ctx, {
    key: "wait-2",
    kind: "duration",
    mode: "yield",
    phase: "background",
    title: "allow server to warm up",
    startedAt: Date.now() - 2_000,
    totalMs: 30_000,
  });

  const latestWidget = fake.widgets.at(-1);
  assert.equal(latestWidget.key, "pi-agent-wait:waiting");
  assert.match(latestWidget.lines.join("\n"), /Waiting · 2 host waits/);
  assert.match(latestWidget.lines.join("\n"), /1 foreground/);
  assert.match(latestWidget.lines.join("\n"), /background task/);
  assert.match(latestWidget.lines.join("\n"), /timer/);
  assert.equal(new Set(fake.widgets.map((entry) => entry.key)).size, 1);
  assert.equal(new Set(fake.statuses.map((entry) => entry.key)).size, 1);

  first.stop();
  second.stop();
  assert.equal(fake.widgets.at(-1).lines, undefined);
  assert.equal(fake.statuses.at(-1).text, undefined);
});

test("background waits collapse to a static footer while the agent keeps working", () => {
  const fake = fakeUiContext(true);
  const ui = new WaitUiCoordinator();
  const controller = ui.start(fake.ctx, {
    key: "detached-1",
    kind: "background-task",
    mode: "yield",
    phase: "background",
    title: "tests (abc123)",
    startedAt: Date.now() - 5_000,
    totalMs: 60_000,
  });

  // Idle/yielded: prominent animated waiting chrome.
  assert.match(fake.widgets.at(-1).lines.join("\n"), /Waiting · background task/);

  // Agent starts useful work: widget disappears; only compact non-spinner status remains.
  ui.setAgentActive(true);
  assert.equal(fake.widgets.at(-1).lines, undefined);
  assert.match(fake.statuses.at(-1).text, /^background: 1 wait · task /);
  assert.doesNotMatch(fake.statuses.at(-1).text, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);

  // Agent becomes idle again while the wait is still pending: full waiting chrome returns.
  ui.setAgentActive(false);
  assert.match(fake.widgets.at(-1).lines.join("\n"), /Waiting · background task/);

  controller.stop();
});

test("a foreground block remains prominent even while an agent run is active", () => {
  const fake = fakeUiContext(true);
  const ui = new WaitUiCoordinator();
  ui.setAgentActive(true);
  const controller = ui.start(fake.ctx, {
    key: "foreground",
    kind: "duration",
    mode: "block",
    phase: "foreground",
    title: "short dependency delay",
    startedAt: Date.now(),
    totalMs: 10_000,
  });
  assert.match(fake.widgets.at(-1).lines.join("\n"), /Waiting · timer/);

  controller.setPhase("background");
  assert.equal(fake.widgets.at(-1).lines, undefined);
  assert.match(fake.statuses.at(-1).text, /^background: 1 wait/);
  controller.stop();
});

test("wait UI is a no-op in headless mode", () => {
  const fake = fakeUiContext(false);
  const ui = new WaitUiCoordinator();
  const controller = ui.start(fake.ctx, {
    key: "headless-wait",
    kind: "duration",
    mode: "yield",
    phase: "background",
    title: "sleep",
    startedAt: Date.now(),
    totalMs: 1_000,
  });
  controller.refresh();
  controller.stop();
  assert.equal(fake.widgets.length, 0);
  assert.equal(fake.statuses.length, 0);
});

function fakeWakePi() {
  const sent = [];
  return {
    pi: {
      sendMessage(message, options) {
        sent.push({ message, options });
      },
    },
    sent,
  };
}

test("WakeCoordinator batches simultaneous completion wakes into one model turn", async () => {
  const fake = fakeWakePi();
  const wakes = new WakeCoordinator(fake.pi, { debounceMs: 5, maxWaitMs: 20, recentDedupeMs: 100 });
  wakes.enqueue({ key: "a", content: "A done", details: { id: "a" } });
  wakes.enqueue({ key: "b", content: "B done", details: { id: "b" } });
  wakes.enqueue({ key: "c", content: "C done", details: { id: "c" } });
  await new Promise((resolve) => setTimeout(resolve, 12));

  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0].options.triggerTurn, true);
  assert.equal(fake.sent[0].options.deliverAs, "followUp");
  assert.match(fake.sent[0].message.content, /3 background events became ready/);
  wakes.dispose();
});

test("WakeCoordinator holds wake events while the main agent is active", async () => {
  const fake = fakeWakePi();
  const wakes = new WakeCoordinator(fake.pi, { debounceMs: 5, maxWaitMs: 20, recentDedupeMs: 100 });
  wakes.setAgentActive(true);
  wakes.enqueue({ key: "a", content: "A done", details: {} });
  wakes.enqueue({ key: "b", content: "B done", details: {} });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(fake.sent.length, 0);
  assert.equal(wakes.pendingCount, 2);

  wakes.setAgentActive(false);
  await new Promise((resolve) => setTimeout(resolve, 12));
  assert.equal(fake.sent.length, 1);
  assert.match(fake.sent[0].message.content, /2 background events became ready/);
  wakes.dispose();
});

test("WakeCoordinator suppresses duplicate completion identities", async () => {
  const fake = fakeWakePi();
  const wakes = new WakeCoordinator(fake.pi, { debounceMs: 5, maxWaitMs: 20, recentDedupeMs: 100 });
  assert.equal(wakes.enqueue({ key: "same", content: "done", details: {} }), true);
  assert.equal(wakes.enqueue({ key: "same", content: "duplicate", details: {} }), false);
  await new Promise((resolve) => setTimeout(resolve, 12));
  assert.equal(fake.sent.length, 1);
  assert.equal(wakes.enqueue({ key: "same", content: "late duplicate", details: {} }), false);
  wakes.dispose();
});

import {
  WaitInterruptionHub,
  combineAbortSignals,
} from "../build-test/src/interrupts.js";

test("user input interrupts foreground waits once and detaches passive UI once", () => {
  const hub = new WaitInterruptionHub();
  let foreground = 0;
  let passive = 0;

  hub.registerForeground(() => {
    foreground += 1;
  });
  hub.registerPassiveUi(() => {
    passive += 1;
  });

  const first = hub.interruptForUserInput();
  assert.deepEqual(first, { foregroundInterrupted: 1, passiveUiDetached: 1 });
  assert.equal(foreground, 1);
  assert.equal(passive, 1);

  const second = hub.interruptForUserInput();
  assert.deepEqual(second, { foregroundInterrupted: 0, passiveUiDetached: 0 });
  assert.equal(foreground, 1);
  assert.equal(passive, 1);
});

test("unregistered waits are not interrupted by later user input", () => {
  const hub = new WaitInterruptionHub();
  let calls = 0;
  const unregister = hub.registerForeground(() => {
    calls += 1;
  });
  unregister();
  hub.interruptForUserInput();
  assert.equal(calls, 0);
});

test("combined abort signal reacts to user interruption without aborting the source signal", async () => {
  const piController = new AbortController();
  const userController = new AbortController();
  const combined = combineAbortSignals([piController.signal, userController.signal]);

  assert.equal(combined.signal.aborted, false);
  userController.abort();
  assert.equal(combined.signal.aborted, true);
  assert.equal(piController.signal.aborted, false);
  combined.dispose();
});

test("terminal completion is recoverable after a foreground waiter is interrupted", async () => {
  const bus = new FakeEventBus();
  const running = task();
  respondToStatus(bus, running);
  const runtime = new BackgroundTaskWaitRuntime(bus, { requestTimeoutMs: 50 });
  runtime.start();

  const userController = new AbortController();
  const waitPromise = runtime.waitForTask(running.id, 500, userController.signal);
  setTimeout(() => userController.abort(), 5);
  const interrupted = await waitPromise;
  assert.equal(interrupted.outcome, "cancelled");

  // The task can finish in the tiny gap before the detached observer is armed.
  const terminal = { ...running, status: "completed", exitCode: 0, endTime: Date.now() };
  bus.emit(BG_TERMINAL_CHANNEL, {
    schema_version: BG_TERMINAL_SCHEMA,
    task: terminal,
  });

  let observed;
  runtime.observeTerminal(running.id, (snapshot) => {
    observed = snapshot;
  });
  await Promise.resolve();
  assert.equal(observed.status, "completed");
  runtime.stop();
});

import {
  BACKGROUND_WORK_PROTOCOL_VERSION,
  BACKGROUND_WORK_REGISTRY_KEY,
  PI_AGENT_WAIT_PROVIDER_NAME,
  PI_AGENT_WAIT_WAKE_CHANNEL,
  BackgroundWorkTracker,
  registerPiSubagentsBackgroundWorkProvider,
} from "../build-test/src/background-work-provider.js";

function resetBackgroundWorkProtocolRegistry() {
  delete globalThis[Symbol.for(BACKGROUND_WORK_REGISTRY_KEY)];
}

test("registers a pi-subagents v1 background-work provider without a direct dependency", () => {
  resetBackgroundWorkProtocolRegistry();
  const bus = new FakeEventBus();
  const tracker = new BackgroundWorkTracker(bus);
  const dispose = registerPiSubagentsBackgroundWorkProvider(tracker);

  try {
    const registry = globalThis[Symbol.for(BACKGROUND_WORK_REGISTRY_KEY)];
    assert.equal(registry.version, BACKGROUND_WORK_PROTOCOL_VERSION);
    const provider = registry.providers.get(PI_AGENT_WAIT_PROVIDER_NAME);
    assert.ok(provider);
    assert.deepEqual(provider.wakeChannels, [PI_AGENT_WAIT_WAKE_CHANNEL]);

    const tracked = tracker.begin({
      id: "task:b12ab34c",
      sessionId: "session-a",
      deadlineAt: Date.now() + 60_000,
    });
    assert.deepEqual(provider.listActiveWork(), [
      { id: "task:b12ab34c", sessionId: "session-a" },
    ]);

    let wakes = 0;
    bus.on(PI_AGENT_WAIT_WAKE_CHANNEL, () => {
      wakes += 1;
    });
    tracked.finish("terminal");
    assert.equal(wakes, 1);
    assert.deepEqual(provider.listActiveWork(), []);
  } finally {
    dispose();
    resetBackgroundWorkProtocolRegistry();
  }
});

test("background-work reconciliation expires only work owned by the requested Pi session", () => {
  resetBackgroundWorkProtocolRegistry();
  const bus = new FakeEventBus();
  const tracker = new BackgroundWorkTracker(bus, () => 1_000);
  const dispose = registerPiSubagentsBackgroundWorkProvider(tracker);

  try {
    const registry = globalThis[Symbol.for(BACKGROUND_WORK_REGISTRY_KEY)];
    const provider = registry.providers.get(PI_AGENT_WAIT_PROVIDER_NAME);
    tracker.begin({ id: "timer:1", sessionId: "session-a", deadlineAt: 900 });
    tracker.begin({ id: "timer:2", sessionId: "session-b", deadlineAt: 900 });

    provider.reconcile({ sessionId: "session-a", nowMs: 1_000 });
    assert.deepEqual(provider.listActiveWork(), [
      { id: "timer:2", sessionId: "session-b" },
    ]);
  } finally {
    dispose();
    resetBackgroundWorkProtocolRegistry();
  }
});

test("background-work provider registration is reload-safe", () => {
  resetBackgroundWorkProtocolRegistry();
  const bus = new FakeEventBus();
  const first = new BackgroundWorkTracker(bus);
  const second = new BackgroundWorkTracker(bus);
  const disposeFirst = registerPiSubagentsBackgroundWorkProvider(first);
  const disposeSecond = registerPiSubagentsBackgroundWorkProvider(second);

  try {
    const registry = globalThis[Symbol.for(BACKGROUND_WORK_REGISTRY_KEY)];
    const replacement = registry.providers.get(PI_AGENT_WAIT_PROVIDER_NAME);
    disposeFirst();
    assert.equal(registry.providers.get(PI_AGENT_WAIT_PROVIDER_NAME), replacement);
  } finally {
    disposeSecond();
    resetBackgroundWorkProtocolRegistry();
  }
});

