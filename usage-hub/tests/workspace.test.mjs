// Comprehensive end-to-end & security test suite for the Native Claude Code Web Workspace:
// - Mock executable claude CLI (stream-json, stdin prompt, --resume, --model, --add-dir, abort)
// - Real cross-process /usr/bin/python3 fcntl.flock(LOCK_EX | LOCK_NB) contention & recovery
// - Magic-byte image verification, binary rejection, path traversal & symlink escape defense
// - Admin-only RBAC (read token -> 403) and same-origin CSRF protection
// - Frontend hash token bootstrap (replaceState scrub), view switcher, IME Enter guard, Markdown/XSS safety

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { openUsageDb } from "../src/db.mjs";
import { createUsageHubServer, scrubStandaloneProcessEnv } from "../src/server.mjs";
import { buildSafeChildEnv, SAFE_CHILD_ENV_KEYS } from "../src/workspace.mjs";
import { parseHashBootstrap, parseSseFrame, renderMarkdownSafe, shouldSendOnKeydown } from "../src/ui/workspace.js";
import { Event, documentFromHtml, installGlobals } from "./fixtures/mini-dom.mjs";
import { HTML, createFakeClock, flush, makeDashboard, res as mockRes } from "./fixtures/ui-harness.mjs";

const ADMIN_TOKEN = "workspace-admin-token-0123456789abcdef";
const AUTH = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const JAUTH = { ...AUTH, "Content-Type": "application/json" };

// Valid 1x1 transparent PNG (genuine PNG signature + IHDR + IDAT + IEND)
const VALID_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** Create a temporary executable mock claude CLI script that speaks official stream-json NDJSON. */
function makeMockClaude(dir, logFile) {
  const scriptPath = path.join(dir, "mock-claude");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  const logLine = JSON.stringify({ cwd: process.cwd(), args, stdin, pid: process.pid }) + "\\n";
  fs.appendFileSync(${JSON.stringify(logFile)}, logLine);

  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const isSlow = stdin.includes("SLOW_ABORT_TEST");
  const isDelta = stdin.includes("STREAM_DELTA_TEST");
  const isMultiStep = stdin.includes("MULTISTEP_QUOTA_TEST");
  const isReconnect = stdin.includes("RECONNECT_STREAM_TEST");
  const isCreateFiles = stdin.includes("CREATE_FILES_TEST");
  const isTwoTurn1 = stdin.includes("TWO_TURN_LONG_TURN1");
  const isTwoTurn2 = stdin.includes("TWO_TURN_LONG_TURN2");
  const resumeIdx = args.indexOf("--resume");
  const sessionId =
    resumeIdx >= 0 && args[resumeIdx + 1]
      ? args[resumeIdx + 1]
      : isTwoTurn1
        ? "claude-sess-two-turn-777"
        : "claude-sess-e2e-001";

  emit({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-4-5" });

  if (isMultiStep) {
    // Step 1: thinking delta + Write/Bash tool_use
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "m_step1" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Step 1: " } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "writing report." } } });
    emit({
      type: "assistant",
      message: {
        id: "m_step1",
        model: "claude-sonnet-4-5",
        content: [
          { type: "thinking", thinking: "Step 1: writing report." },
          { type: "tool_use", id: "tu_write", name: "Write", input: { file_path: "summary.md", content: "# OK" } },
          { type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "echo verified" } },
        ],
      },
    });
    emit({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_write", content: "Wrote summary.md", is_error: false },
          { type: "tool_result", tool_use_id: "tu_bash", content: "verified", is_error: false },
        ],
      },
    });
    // Step 2: after tool_result, new stream_event text deltas must NOT be suppressed or duplicated
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "m_step2" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Report " } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "created and verified!" } } });
    emit({
      type: "assistant",
      message: {
        id: "m_step2",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "Report created and verified!" }],
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    emit({
      type: "rate_limit_event",
      rate_limit_info: {
        unifiedWindows: {
          five_hour: { utilization: 0.37, resetsAt: nowSec + 7200, status: "allowed" },
          seven_day: { utilization: 0.14, resetsAt: nowSec + 86400 * 3, status: "allowed" },
        },
      },
    });
    emit({
      type: "result",
      subtype: "success",
      session_id: sessionId,
      is_error: false,
      total_cost_usd: 0.0123,
      duration_ms: 210,
      usage: { input_tokens: 1500, output_tokens: 350, cache_read_input_tokens: 4000, cache_creation_input_tokens: 200 },
    });
    return;
  }

  if (isTwoTurn1) {
    const pathMod = require("node:path");
    fs.writeFileSync(pathMod.join(process.cwd(), "turn1-artifact.txt"), "Turn 1 written artifact\\n", "utf8");
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "m_t1_s1" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Turn1-Think-A: " } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "preparing write." } } });
    emit({
      type: "assistant",
      message: {
        id: "m_t1_s1",
        model: "claude-sonnet-4-5",
        content: [
          { type: "thinking", thinking: "Turn1-Think-A: preparing write." },
          { type: "tool_use", id: "tu_t1_write", name: "Write", input: { file_path: "turn1-artifact.txt", content: "Turn 1 written artifact\\n" } },
        ],
      },
    });
    emit({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "tu_t1_write", content: "Wrote turn1-artifact.txt", is_error: false }],
      },
    });
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "m_t1_s2" } } });
    const t1Chunks = Array.from({ length: 10 }, (_, i) => "[T1-CHUNK-" + (i + 1) + "] ");
    for (const ch of t1Chunks) {
      emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: ch } } });
    }
    emit({
      type: "assistant",
      message: {
        id: "m_t1_s2",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: t1Chunks.join("") }],
      },
    });
    emit({
      type: "result",
      subtype: "success",
      session_id: sessionId,
      is_error: false,
      total_cost_usd: 0.0085,
      duration_ms: 190,
      usage: { input_tokens: 400, output_tokens: 180, cache_read_input_tokens: 1200, cache_creation_input_tokens: 100 },
    });
    return;
  }

  if (isTwoTurn2) {
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "m_t2_s1" } } });
    const t2Chunks = Array.from({ length: 10 }, (_, i) => "[T2-CHUNK-" + (i + 1) + "] ");
    // Emit first 3 chunks right away so client receives chunk 3 and disconnects mid-stream
    for (let i = 0; i < 3; i++) {
      emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: t2Chunks[i] } } });
    }
    let idx = 3;
    const timer = setInterval(() => {
      if (idx < t2Chunks.length) {
        emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: t2Chunks[idx] } } });
        idx += 1;
        return;
      }
      clearInterval(timer);
      emit({
        type: "assistant",
        message: {
          id: "m_t2_s1",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: t2Chunks.join("") }],
        },
      });
      emit({
        type: "result",
        subtype: "success",
        session_id: sessionId,
        is_error: false,
        total_cost_usd: 0.0091,
        duration_ms: 620,
        usage: { input_tokens: 520, output_tokens: 210, cache_read_input_tokens: 1600, cache_creation_input_tokens: 0 },
      });
      process.exit(0);
    }, 55);
    return;
  }

  if (isReconnect) {
    emit({ type: "stream_event", event: { type: "message_start", message: { id: "m_re" } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Prefix-Part-1 " } } });
    setTimeout(() => {
      emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Suffix-Part-2!" } } });
      emit({ type: "assistant", message: { id: "m_re", content: [{ type: "text", text: "Prefix-Part-1 Suffix-Part-2!" }] } });
      emit({ type: "result", subtype: "success", session_id: sessionId, is_error: false, total_cost_usd: 0.002, duration_ms: 450, usage: { input_tokens: 50, output_tokens: 20 } });
      process.exit(0);
    }, 450);
    return;
  }

  if (isCreateFiles) {
    const pathMod = require("node:path");
    fs.writeFileSync(pathMod.join(process.cwd(), "report.md"), "# Quarterly Report\\nRevenue up 42%.\\n", "utf8");
    fs.mkdirSync(pathMod.join(process.cwd(), "out"), { recursive: true });
    fs.writeFileSync(pathMod.join(process.cwd(), "out", "data.csv"), "k,v\\nalpha,10\\nbeta,20\\n", "utf8");
    fs.writeFileSync(
      pathMod.join(process.cwd(), "chart.png"),
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
    );
    emit({ type: "assistant", message: { id: "m_files", content: [{ type: "text", text: "Generated report.md, out/data.csv, and chart.png." }] } });
    emit({ type: "result", subtype: "success", session_id: sessionId, is_error: false, total_cost_usd: 0.003, duration_ms: 95, usage: { input_tokens: 80, output_tokens: 30 } });
    return;
  }

  if (isDelta) {
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Step A. " } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Step B." } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } } });
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "world!" } } });
    // Final assistant summary block must NOT duplicate already-streamed delta text/thinking
    emit({ type: "assistant", message: { id: "m_delta", content: [{ type: "thinking", thinking: "Step A. Step B." }, { type: "text", text: "Hello world!" }] } });
    emit({ type: "result", subtype: "success", session_id: sessionId, is_error: false, total_cost_usd: 0.001, duration_ms: 88, usage: { input_tokens: 10, output_tokens: 5 } });
    return;
  }

  if (isSlow) {
    emit({ type: "assistant", message: { id: "m_slow", content: [{ type: "text", text: "Partial reply before abort..." }] } });
    process.on("SIGTERM", () => {
      process.exit(143);
    });
    setTimeout(() => process.exit(0), 30000);
    return;
  }

  emit({
    type: "assistant",
    message: {
      id: "m_1",
      content: [
        { type: "thinking", thinking: "Inspecting workspace files carefully." },
        { type: "tool_use", id: "tool_r1", name: "Read", input: { file_path: "README.md" } },
      ],
    },
  });
  emit({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "tool_r1", content: "# Project README\\nEverything looks healthy.", is_error: false }],
    },
  });
  emit({
    type: "assistant",
    message: {
      id: "m_2",
      content: [
        {
          type: "text",
          text: "Checked your request (" + (resumeIdx >= 0 ? "resumed" : "fresh") + ").\\n\\n\`\`\`js\\nconsole.log('ok');\\n\`\`\`\\n\\nLiteral XSS check: <img src=x onerror=alert(1)>",
        },
      ],
    },
  });
  emit({
    type: "result",
    subtype: "success",
    session_id: sessionId,
    is_error: false,
    total_cost_usd: 0.0042,
    duration_ms: 321,
    usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 },
  });
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function parseSseAll(rawText) {
  const frames = [];
  for (const part of String(rawText || "").split(/\r?\n\r?\n/)) {
    const f = parseSseFrame(part);
    if (f) frames.push(f);
  }
  return frames;
}

async function startWorkspaceHub(extra = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-ws-"));
  const workspaceRoot = path.join(tmpDir, "workspaces");
  const lockFile = path.join(tmpDir, "session.lock");
  const egressLockFile = path.join(tmpDir, "egress-mismatch.lock");
  const logFile = path.join(tmpDir, "claude-calls.jsonl");
  const mockClaude = makeMockClaude(tmpDir, logFile);

  const hub = createUsageHubServer({
    dbPath: path.join(tmpDir, "hub.db"),
    ingestToken: ADMIN_TOKEN,
    scanIntervalMs: 0,
    refreshEnv: {},
    workspaceRoot,
    sessionLockFile: lockFile,
    egressLockFiles: [egressLockFile],
    claudeBin: mockClaude,
    workspaceAbortGraceMs: 500,
    ...extra,
  });
  await new Promise((r) => hub.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${hub.server.address().port}`;

  return {
    ...hub,
    base,
    tmpDir,
    workspaceRoot,
    lockFile,
    egressLockFile,
    logFile,
    mockClaude,
    readCalls() {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    },
    async closeAll() {
      await hub.close(500);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

// =========================================================================
// 1. End-to-End Backend Lifecycle
// =========================================================================

describe("workspace backend: full lifecycle with mock claude stream-json", () => {
  test("project CRUD -> session -> PNG upload & magic check -> turn 1 -> turn 2 --resume -> abort -> delete cleanup", async () => {
    const h = await startWorkspaceHub();
    try {
      // Status
      const stRes = await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH });
      assert.equal(stRes.status, 200);
      const st = await stRes.json();
      assert.equal(st.ok, true);
      assert.equal(st.claudeBinAvailable, true);
      assert.equal(st.lockBusy, false);
      assert.equal(st.activeSessionId, "");
      assert.ok(Array.isArray(st.models) && st.models.length >= 4);

      // Projects: default exists, create new project, duplicate -> 409
      const projCreate = await fetch(`${h.base}/api/v1/workspace/projects`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ name: "demo-app" }),
      });
      assert.equal(projCreate.status, 201);
      const projDup = await fetch(`${h.base}/api/v1/workspace/projects`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ name: "demo-app" }),
      });
      assert.equal(projDup.status, 409);

      const projList = await (await fetch(`${h.base}/api/v1/workspace/projects`, { headers: AUTH })).json();
      assert.deepEqual(
        projList.projects.map((p) => p.name),
        ["default", "demo-app"],
      );

      // Create session in demo-app
      const sessRes = await fetch(`${h.base}/api/v1/workspace/sessions`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ project: "demo-app" }),
      });
      assert.equal(sessRes.status, 201);
      const { session } = await sessRes.json();
      assert.equal(session.project, "demo-app");
      assert.equal(session.claude_session_id, "");

      // Upload genuine PNG -> 201
      const upOk = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          filename: "screenshot.png",
          mimeType: "image/png",
          dataBase64: VALID_PNG_B64,
        }),
      });
      assert.equal(upOk.status, 201);
      const { attachment: pngAtt } = await upOk.json();
      assert.equal(pngAtt.kind, "image");
      assert.equal(pngAtt.mimeType, "image/png");
      assert.ok(pngAtt.safeName.endsWith(".png"));

      // Fetch verified image attachment back -> 200 image/png
      const imgGet = await fetch(
        `${h.base}/api/v1/workspace/sessions/${encodeURIComponent(session.id)}/attachments/${encodeURIComponent(pngAtt.safeName)}`,
        { headers: AUTH },
      );
      assert.equal(imgGet.status, 200);
      assert.equal(imgGet.headers.get("content-type"), "image/png");

      // Upload forged PNG (text masquerading as .png) -> 400 invalid_image_magic
      const fakePng = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          filename: "evil.png",
          mimeType: "image/png",
          dataBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
        }),
      });
      assert.equal(fakePng.status, 400);
      assert.equal((await fakePng.json()).error, "invalid_image_magic");

      // Upload binary with NUL byte masquerading as .txt -> 400 binary_file_rejected
      const fakeTxt = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          filename: "notes.txt",
          mimeType: "text/plain",
          dataBase64: Buffer.from([0x41, 0x00, 0x42, 0x43]).toString("base64"),
        }),
      });
      assert.equal(fakeTxt.status, 400);
      assert.equal((await fakeTxt.json()).error, "binary_file_rejected");

      // Upload unsupported executable extension -> 400 unsupported_file_type
      const badExt = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          filename: "payload.exe",
          dataBase64: Buffer.from("hello").toString("base64"),
        }),
      });
      assert.equal(badExt.status, 400);
      assert.equal((await badExt.json()).error, "unsupported_file_type");

      // Upload valid text/code file (.py) -> 201, and >8 attachments on chat -> 400 too_many_attachments
      const pyUp = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          filename: "check.py",
          mimeType: "text/x-python",
          dataBase64: Buffer.from("print('hello')\n").toString("base64"),
        }),
      });
      assert.equal(pyUp.status, 201);
      const { attachment: pyAtt } = await pyUp.json();
      assert.equal(pyAtt.kind, "text");

      const tooMany = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          message: "too many",
          attachments: Array.from({ length: 9 }, () => pyAtt),
        }),
      });
      assert.equal(tooMany.status, 400);
      assert.equal((await tooMany.json()).error, "too_many_attachments");

      // Turn 1: SSE chat with PNG attachment
      const secretPrompt = "Please inspect this screenshot and summarize README.md";
      const chat1 = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          message: secretPrompt,
          attachments: [pngAtt],
        }),
      });
      assert.equal(chat1.status, 200);
      assert.match(chat1.headers.get("content-type"), /text\/event-stream/);
      const frames1 = parseSseAll(await chat1.text());
      const types1 = frames1.map((f) => f.event);
      assert.ok(types1.includes("start"), types1.join(","));
      assert.ok(types1.includes("init"), types1.join(","));
      assert.ok(types1.includes("thinking"), types1.join(","));
      assert.ok(types1.includes("tool_use"), types1.join(","));
      assert.ok(types1.includes("tool_result"), types1.join(","));
      assert.ok(types1.includes("text"), types1.join(","));
      assert.ok(types1.includes("done"), types1.join(","));

      // Verify mock claude invocation: prompt ONLY via stdin (never argv), cwd inside demo-app, --add-dir passed
      const calls1 = h.readCalls();
      assert.equal(calls1.length, 1);
      assert.equal(fs.realpathSync(calls1[0].cwd), fs.realpathSync(path.join(h.workspaceRoot, "demo-app")));
      assert.equal(calls1[0].args.includes(secretPrompt), false, "user prompt must NEVER appear in argv");
      assert.ok(calls1[0].args.includes("-p"));
      assert.ok(calls1[0].args.includes("stream-json"));
      assert.ok(calls1[0].args.includes("--add-dir"));
      assert.equal(calls1[0].args.includes("--resume"), false, "first turn has no --resume");
      assert.ok(calls1[0].stdin.includes(secretPrompt));
      assert.ok(calls1[0].stdin.includes(pngAtt.safeName));

      // Verify DB persistence after turn 1
      const detail1 = await (await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, { headers: AUTH })).json();
      assert.equal(detail1.session.claude_session_id, "claude-sess-e2e-001");
      assert.equal(detail1.session.turn_count, 1);
      assert.equal(detail1.session.total_tokens, 965);
      assert.ok(detail1.session.title.startsWith("Please inspect"), detail1.session.title);
      assert.equal(detail1.messages.length, 2);
      assert.equal(detail1.messages[0].role, "user");
      assert.equal(detail1.messages[0].attachments[0].absPath, undefined, "server absPath never leaked in API");
      assert.equal(detail1.messages[1].role, "assistant");
      assert.equal(detail1.messages[1].status, "done");
      assert.match(detail1.messages[1].thinking, /Inspecting workspace files/);
      assert.equal(detail1.messages[1].tool_events.length, 1);
      assert.equal(detail1.messages[1].tool_events[0].name, "Read");
      assert.equal(detail1.messages[1].tool_events[0].done, true);

      // Turn 2: automatically carries --resume claude-sess-e2e-001 and --model opus
      const chat2 = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "Follow up question", model: "opus" }),
      });
      assert.equal(chat2.status, 200);
      const frames2 = parseSseAll(await chat2.text());
      assert.ok(frames2.some((f) => f.event === "done"));

      const calls2 = h.readCalls();
      assert.equal(calls2.length, 2);
      const rIdx = calls2[1].args.indexOf("--resume");
      assert.ok(rIdx >= 0 && calls2[1].args[rIdx + 1] === "claude-sess-e2e-001", "turn 2 must pass --resume");
      const mIdx = calls2[1].args.indexOf("--model");
      assert.ok(mIdx >= 0 && calls2[1].args[mIdx + 1] === "opus", "turn 2 must pass --model opus");

      // PATCH session rename
      const patchRes = await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, {
        method: "PATCH",
        headers: JAUTH,
        body: JSON.stringify({ title: "Renamed Audit Session", model: "haiku" }),
      });
      assert.equal(patchRes.status, 200);
      const patched = await patchRes.json();
      assert.equal(patched.session.title, "Renamed Audit Session");
      assert.equal(patched.session.model, "haiku");

      // Turn 3: mid-run abort releases flock immediately and marks message "aborted"
      const slowResp = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "SLOW_ABORT_TEST" }),
      });
      assert.equal(slowResp.status, 200);
      const reader = slowResp.body.getReader();
      const dec = new TextDecoder();
      let sseAccum = "";
      while (!sseAccum.includes("Partial reply before abort")) {
        const { value, done } = await reader.read();
        if (done) break;
        sseAccum += dec.decode(value, { stream: true });
      }
      assert.match(sseAccum, /Partial reply before abort/);

      // Status reports active lockBusy while turn is streaming
      const stBusy = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stBusy.lockBusy, true);
      assert.equal(stBusy.activeSessionId, session.id);

      // Deleting an actively running session must be rejected with 409
      const delBusy = await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, {
        method: "DELETE",
        headers: AUTH,
      });
      assert.equal(delBusy.status, 409);

      // Abort running turn
      const abortRes = await fetch(`${h.base}/api/v1/workspace/abort`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id }),
      });
      assert.equal(abortRes.status, 200);
      const abortBody = await abortRes.json();
      assert.equal(abortBody.aborted, true);

      // Drain rest of SSE stream
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sseAccum += dec.decode(value, { stream: true });
      }
      sseAccum += dec.decode();
      const slowFrames = parseSseAll(sseAccum);
      assert.ok(slowFrames.some((f) => f.event === "aborted"), "SSE stream emits aborted event");

      // Lock must now be free and aborted message saved
      const stAfter = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stAfter.lockBusy, false);
      const detailAfterAbort = await (await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, { headers: AUTH })).json();
      const lastMsg = detailAfterAbort.messages.at(-1);
      assert.equal(lastMsg.status, "aborted");
      assert.match(lastMsg.content, /Partial reply before abort/);

      // Delete session cleans DB + removes attachment directory from disk
      const attachDir = path.join(h.workspaceRoot, "demo-app", ".workspace-attachments", session.id);
      assert.equal(fs.existsSync(attachDir), true);
      const delRes = await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, {
        method: "DELETE",
        headers: AUTH,
      });
      assert.equal(delRes.status, 200);
      assert.equal(fs.existsSync(attachDir), false, "attachments dir must be removed on session delete");
      const gone = await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, { headers: AUTH });
      assert.equal(gone.status, 404);
    } finally {
      await h.closeAll();
    }
  });

  test("stream_event deltas do not duplicate text or thinking when assistant summary follows", async () => {
    const h = await startWorkspaceHub();
    try {
      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();
      const res = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "STREAM_DELTA_TEST" }),
      });
      assert.equal(res.status, 200);
      const frames = parseSseAll(await res.text());
      const done = frames.find((f) => f.event === "done");
      assert.ok(done);
      assert.equal(done.data.message.content, "Hello world!");
      assert.equal(done.data.message.thinking, "Step A. Step B.");
    } finally {
      await h.closeAll();
    }
  });
});

// =========================================================================
// 2. Real Cross-Process Python fcntl.flock() Lock Contention
// =========================================================================

describe("workspace backend: cross-process POSIX fcntl.flock() lock interoperability", () => {
  test("external /usr/bin/python3 flock causes immediate 409 session_busy; releasing restores 200 streaming", async () => {
    const h = await startWorkspaceHub();
    let pyLocker = null;
    try {
      const sessRes = await fetch(`${h.base}/api/v1/workspace/sessions`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ project: "default" }),
      });
      const { session } = await sessRes.json();

      // Spawn an external Python process holding fcntl.flock(LOCK_EX | LOCK_NB) on h.lockFile
      const holderCode = [
        "import fcntl, os, sys",
        "fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)",
        "fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
        "sys.stdout.write('HELD\\n'); sys.stdout.flush()",
        "sys.stdin.read()",
      ].join("\n");

      pyLocker = spawn("/usr/bin/python3", ["-u", "-c", holderCode, h.lockFile], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      await new Promise((resolve, reject) => {
        let out = "";
        pyLocker.stdout.setEncoding("utf8");
        pyLocker.stdout.on("data", (d) => {
          out += d;
          if (out.includes("HELD")) resolve();
        });
        pyLocker.once("error", reject);
        pyLocker.once("close", (code) => {
          if (!out.includes("HELD")) reject(new Error(`python locker exited early: ${code}`));
        });
      });

      // Status reports lockBusy = true
      const stBusy = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stBusy.lockBusy, true);

      // Chat immediately rejects with 409 session_busy
      const busyRes = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "Should be blocked by flock" }),
      });
      assert.equal(busyRes.status, 409);
      const busyBody = await busyRes.json();
      assert.equal(busyBody.ok, false);
      assert.equal(busyBody.error, "session_busy");
      assert.match(busyBody.message, /当前独享账号正在其他终端或会话执行任务/);
      assert.equal(h.readCalls().length, 0, "mock claude must NOT have been spawned while lock is held");

      // Release external Python lock
      await new Promise((resolve) => {
        pyLocker.once("close", resolve);
        pyLocker.stdin.end();
      });
      pyLocker = null;

      // Status now reports lockBusy = false, and chat succeeds with 200 SSE
      const stFree = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stFree.lockBusy, false);

      const okRes = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "Now lock is free" }),
      });
      assert.equal(okRes.status, 200);
      const frames = parseSseAll(await okRes.text());
      assert.ok(frames.some((f) => f.event === "done"));
      assert.equal(h.readCalls().length, 1);
    } finally {
      if (pyLocker) {
        try { pyLocker.kill("SIGKILL"); } catch {}
      }
      await h.closeAll();
    }
  });

  test("P1-6: real server/single/single-run.sh <-> UsageHub Web Workspace bidirectional flock mutual exclusion", async () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");
    const singleRunScript = path.join(repoRoot, "server", "single", "single-run.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-single-lock-"));
    const sharedLock = path.join(tmpDir, "fleet-control", "session.lock");
    const singleConf = path.join(tmpDir, "single.conf");
    const cliWs = path.join(tmpDir, "cli-ws");
    const cliClaude = path.join(tmpDir, "cli-mock-claude");
    const readyFile = path.join(tmpDir, "cli.ready");
    const releaseFile = path.join(tmpDir, "cli.release");

    fs.writeFileSync(
      singleConf,
      [
        'ORCA_SINGLE_ENV_NAME="single-e2e"',
        `ORCA_SESSION_LOCK_FILE="${sharedLock}"`,
        `SINGLE_WORKSPACE_DIR="${cliWs}"`,
        `FLEET_ROOT="${path.join(tmpDir, "fleet")}"`,
      ].join("\n") + "\n",
      "utf8",
    );

    fs.writeFileSync(
      cliClaude,
      `#!/usr/bin/env bash
set -euo pipefail
PROMPT="$(cat)"
if [ "\${PROMPT}" = "CLI_HOLD_UNTIL_RELEASE" ]; then
  : > "${readyFile}"
  for _ in $(seq 1 100); do
    [ -f "${releaseFile}" ] && break
    sleep 0.05
  done
  echo "CLI_RELEASED_OK"
  exit 0
fi
echo "CLI_QUICK_OK:\${PROMPT}"
`,
      { mode: 0o755 },
    );

    // Start UsageHub WITHOUT explicit sessionLockFile — must resolve ORCA_SESSION_LOCK_FILE from single.conf
    const hub = await startWorkspaceHub({
      sessionLockFile: undefined,
      singleNodeMode: true,
      singleConfPath: singleConf,
    });
    let cliProc = null;
    try {
      const { session } = await (
        await fetch(`${hub.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();

      // --- Direction A: CLI single-run.sh holds lock -> Web status=busy & chat=409 ---
      cliProc = spawn("bash", [singleRunScript, "--prompt-stdin", "--stream", "--quiet"], {
        env: {
          ...process.env,
          ORCA_SINGLE_CONF: singleConf,
          ORCA_CLAUDE_BIN: cliClaude,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      cliProc.stdin.end("CLI_HOLD_UNTIL_RELEASE");

      // Wait until CLI mock claude is actively running under flock
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(fs.existsSync(readyFile), true, "single-run.sh must start mock claude under flock");

      const stCliBusy = await (await fetch(`${hub.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stCliBusy.lockBusy, true, "UsageHub status must report lockBusy=true while single-run.sh holds lock");

      const webBlocked = await fetch(`${hub.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "blocked by single-run.sh" }),
      });
      assert.equal(webBlocked.status, 409, "UsageHub chat must reject with 409 while single-run.sh holds lock");
      assert.equal((await webBlocked.json()).error, "session_busy");
      assert.equal(hub.readCalls().length, 0);

      // Signal CLI to finish & wait for lock release
      fs.writeFileSync(releaseFile, "go\n");
      const cliExit = await new Promise((resolve) => cliProc.once("close", resolve));
      cliProc = null;
      assert.equal(cliExit, 0);

      const stAfterCli = await (await fetch(`${hub.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stAfterCli.lockBusy, false, "UsageHub status must report lockBusy=false after single-run.sh exits");

      // --- Direction B: Web Workspace holds lock -> CLI single-run.sh exits 3 (account_busy) ---
      const slowResp = await fetch(`${hub.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "SLOW_ABORT_TEST" }),
      });
      assert.equal(slowResp.status, 200);
      const reader = slowResp.body.getReader();
      const dec = new TextDecoder();
      let sseBuf = "";
      while (!sseBuf.includes("Partial reply before abort")) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuf += dec.decode(value, { stream: true });
      }

      const cliBlocked = spawnSync("bash", [singleRunScript, "--prompt-stdin", "--json", "--quiet"], {
        input: "blocked-by-web",
        encoding: "utf8",
        env: {
          ...process.env,
          ORCA_SINGLE_CONF: singleConf,
          ORCA_CLAUDE_BIN: cliClaude,
        },
        timeout: 8000,
      });
      assert.equal(cliBlocked.status, 3, `single-run.sh must exit 3 while Web holds lock (stderr=${cliBlocked.stderr})`);
      const cliBlockedJson = JSON.parse(cliBlocked.stdout.trim());
      assert.equal(cliBlockedJson.ok, false);
      assert.equal(cliBlockedJson.error, "account_busy");

      // Abort Web turn so lock releases, then verify CLI succeeds immediately
      const abortRes = await fetch(`${hub.base}/api/v1/workspace/abort`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id }),
      });
      assert.equal(abortRes.status, 200);
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }

      const cliAfterWeb = spawnSync("bash", [singleRunScript, "--prompt-stdin", "--json", "--quiet"], {
        input: "after-web-release",
        encoding: "utf8",
        env: {
          ...process.env,
          ORCA_SINGLE_CONF: singleConf,
          ORCA_CLAUDE_BIN: cliClaude,
        },
        timeout: 8000,
      });
      assert.equal(cliAfterWeb.status, 0, `single-run.sh must succeed after Web releases lock (stderr=${cliAfterWeb.stderr})`);
      const cliOkJson = JSON.parse(cliAfterWeb.stdout.trim());
      assert.equal(cliOkJson.ok, true);
      assert.match(cliOkJson.result, /CLI_QUICK_OK:after-web-release/);
    } finally {
      if (cliProc) {
        try { cliProc.kill("SIGKILL"); } catch {}
      }
      await hub.closeAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// =========================================================================
// 3. Security Boundaries: Path Traversal, Symlink Escape, RBAC 403, CSRF
// =========================================================================

describe("workspace security: traversal, symlinks, RBAC readToken 403, CSRF", () => {
  test("blocks path traversal names, symlink escapes, forged attachment paths, readToken 403, and cross-origin CSRF", async () => {
    const h = await startWorkspaceHub();
    try {
      // Path traversal project names -> 400
      for (const bad of ["../etc", "..", ".hidden", "a/b", "foo..bar", "has space", ""]) {
        const r = await fetch(`${h.base}/api/v1/workspace/projects`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ name: bad }),
        });
        assert.equal(r.status, 400, `project name ${JSON.stringify(bad)} must be 400`);
      }

      // Symlink pointing outside workspaceRoot is excluded from list and blocked with 403
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-outside-"));
      try {
        fs.symlinkSync(outsideDir, path.join(h.workspaceRoot, "escape-link"));
        const list = await (await fetch(`${h.base}/api/v1/workspace/projects`, { headers: AUTH })).json();
        assert.equal(
          list.projects.some((p) => p.name === "escape-link"),
          false,
          "escaping symlink must never appear in projects list",
        );
        const sessEscape = await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "escape-link" }),
        });
        assert.equal(sessEscape.status, 403);
        assert.equal((await sessEscape.json()).error, "path_traversal_blocked");
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }

      // Create valid session to test attachment traversal & CSRF
      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();

      // Forged attachment safeName traversal in chat -> 400
      const attTrav = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          message: "read secret",
          attachments: [{ safeName: "../../etc/passwd", filename: "passwd" }],
        }),
      });
      assert.equal(attTrav.status, 400);

      // Cross-origin CSRF blocked -> 403
      const csrfOrigin = await fetch(`${h.base}/api/v1/workspace/sessions`, {
        method: "POST",
        headers: { ...JAUTH, Origin: "https://evil.attacker.example" },
        body: JSON.stringify({ project: "default" }),
      });
      assert.equal(csrfOrigin.status, 403);
      assert.equal((await csrfOrigin.json()).error, "csrf_origin_mismatch");

      const csrfFetchSite = await fetch(`${h.base}/api/v1/workspace/abort`, {
        method: "POST",
        headers: { ...JAUTH, "Sec-Fetch-Site": "cross-site" },
        body: "{}",
      });
      assert.equal(csrfFetchSite.status, 403);

      // Create a read-only API token and verify every workspace endpoint returns 403
      const tokRes = await fetch(`${h.base}/api/v1/tokens`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ role: "read", name: "readonly-viewer" }),
      });
      assert.equal(tokRes.status, 201);
      const { token: readToken } = await tokRes.json();
      const READ_AUTH = { Authorization: `Bearer ${readToken}`, "Content-Type": "application/json" };

      for (const [method, endpoint, body] of [
        ["GET", "/api/v1/workspace/status"],
        ["GET", "/api/v1/workspace/projects"],
        ["POST", "/api/v1/workspace/projects", { name: "nope" }],
        ["GET", "/api/v1/workspace/projects/default/files"],
        ["GET", "/api/v1/workspace/projects/default/file-preview?path=a.txt"],
        ["GET", "/api/v1/workspace/projects/default/download?path=a.txt"],
        ["GET", "/api/v1/workspace/projects/default/archive.zip"],
        ["GET", "/api/v1/workspace/sessions"],
        ["POST", "/api/v1/workspace/sessions", { project: "default" }],
        ["GET", `/api/v1/workspace/sessions/${session.id}`],
        ["GET", `/api/v1/workspace/sessions/${session.id}/stream`],
        ["PATCH", `/api/v1/workspace/sessions/${session.id}`, { title: "nope" }],
        ["DELETE", `/api/v1/workspace/sessions/${session.id}`],
        ["POST", "/api/v1/workspace/upload", { sessionId: session.id, filename: "a.txt", dataBase64: "QQ==" }],
        ["POST", "/api/v1/workspace/chat", { sessionId: session.id, message: "hi" }],
        ["POST", "/api/v1/workspace/abort", {}],
      ]) {
        const r = await fetch(`${h.base}${endpoint}`, {
          method,
          headers: READ_AUTH,
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(r.status, 403, `readToken must get 403 on ${method} ${endpoint}`);
      }

      // Login with read-only token via session cookie also gets 403 on workspace
      const loginRo = await fetch(`${h.base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: readToken }),
      });
      assert.equal(loginRo.status, 200);
      const roCookie = loginRo.headers.get("set-cookie").split(";")[0];
      const wsWithRoCookie = await fetch(`${h.base}/api/v1/workspace/status`, {
        headers: { Cookie: roCookie },
      });
      assert.equal(wsWithRoCookie.status, 403);
    } finally {
      await h.closeAll();
    }
  });
});

// =========================================================================
// 4. Frontend UI: Hash Token Scrub, View Switch, IME Guard, Markdown/XSS
// =========================================================================

describe("workspace frontend: hash auto-login, IME composition guard, safe markdown & XSS", () => {
  test("parseHashBootstrap extracts token & view and produces token-free cleanHash", () => {
    const a = parseHashBootstrap("#tab=workspace&token=secret-admin-key-123", "");
    assert.deepEqual(a, { view: "workspace", token: "secret-admin-key-123", cleanHash: "#tab=workspace", hadToken: true });

    const b = parseHashBootstrap("#token=only-token", "?tab=workspace");
    assert.deepEqual(b, { view: "workspace", token: "only-token", cleanHash: "", hadToken: true });

    const c = parseHashBootstrap("", "");
    assert.deepEqual(c, { view: "", token: "", cleanHash: "", hadToken: false });
  });

  test("shouldSendOnKeydown blocks Chinese IME composition (isComposing, keyCode 229, composing flag) and Shift+Enter", () => {
    assert.equal(shouldSendOnKeydown({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13 }, false), true);
    assert.equal(shouldSendOnKeydown({ key: "Enter", shiftKey: true, isComposing: false, keyCode: 13 }, false), false);
    assert.equal(shouldSendOnKeydown({ key: "Enter", shiftKey: false, isComposing: true, keyCode: 13 }, false), false);
    assert.equal(shouldSendOnKeydown({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 229 }, false), false);
    assert.equal(shouldSendOnKeydown({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13 }, true), false);
  });

  test("renderMarkdownSafe renders code blocks & lists while neutralizing XSS payloads as pure text", () => {
    const doc = documentFromHtml("<!doctype html><html><body><div id='out'></div></body></html>");
    const g = installGlobals(doc);
    try {
      const out = doc.getElementById("out");
      const hostile = [
        "# Heading <img src=x onerror=alert(1)>",
        "",
        "Inline `<script>evil()</script>` and **bold** and <img src=x onerror=alert(2)>.",
        "",
        "- Item 1 <script>bad()</script>",
        "- Item 2",
        "",
        "```js",
        "const x = '<img src=x onerror=alert(3)>';",
        "```",
      ].join("\n");
      renderMarkdownSafe(out, hostile);

      // Zero injected <img> or <script> nodes anywhere in DOM
      assert.equal(doc.created.includes("img"), false);
      assert.equal(doc.created.includes("script"), false);
      assert.ok(out.querySelector(".ws-code-block"), "fenced code block rendered");
      assert.ok(out.querySelector(".ws-copy-btn"), "copy button rendered");
      assert.ok(out.querySelector(".ws-inline-code"), "inline code rendered");
      assert.ok(out.textContent.includes("<img src=x onerror=alert(1)>"), "XSS string preserved safely as text");
      assert.ok(out.textContent.includes("const x = '<img src=x onerror=alert(3)>';"), "code block text preserved");
    } finally {
      g.restore();
    }
  });

  test("boot with #tab=workspace&token=... scrubs token via replaceState, auto-logins, opens workspace, guards IME, and switches to analytics", async () => {
    const doc = documentFromHtml(HTML);
    const calls = [];
    let chatCalls = 0;
    const fetchMock = async (url, init = {}) => {
      const u = new URL(url, "http://hub.test");
      const bodyObj = init.body ? JSON.parse(init.body) : null;
      calls.push({ path: u.pathname, method: init.method || "GET", body: bodyObj });

      if (u.pathname === "/api/auth/login") return mockRes(200, { ok: true, authenticated: true });
      if (u.pathname === "/api/auth/status") return mockRes(200, { ok: true, authenticated: true });
      if (u.pathname === "/api/v1/workspace/status") {
        return mockRes(200, { ok: true, claudeBinAvailable: true, lockBusy: false, activeSessionId: "", workspaceRoot: "/workspace", models: [] });
      }
      if (u.pathname === "/api/v1/workspace/projects") {
        return mockRes(200, { ok: true, workspaceRoot: "/workspace", projects: [{ name: "default", updated_at: Date.now() }] });
      }
      if (u.pathname === "/api/v1/workspace/sessions" && (init.method || "GET") === "GET") {
        return mockRes(200, { ok: true, sessions: [] });
      }
      if (u.pathname === "/api/v1/workspace/sessions" && init.method === "POST") {
        return mockRes(201, {
          ok: true,
          session: { id: "ws_ui_1", title: "", project: "default", model: "", claude_session_id: "", created_at: Date.now(), updated_at: Date.now(), total_cost_usd: 0, total_tokens: 0, turn_count: 0 },
        });
      }
      if (u.pathname === "/api/v1/workspace/chat") {
        chatCalls += 1;
        const sseText =
          `event: start\ndata: ${JSON.stringify({ sessionId: "ws_ui_1", assistantMessageId: "a1", title: "Hello IME" })}\n\n` +
          `event: text\ndata: ${JSON.stringify({ sessionId: "ws_ui_1", delta: "Reply with <img src=x onerror=alert(1)>" })}\n\n` +
          `event: done\ndata: ${JSON.stringify({ sessionId: "ws_ui_1", message: { id: "a1", role: "assistant", content: "Reply with <img src=x onerror=alert(1)>", thinking: "", tool_events: [], attachments: [], usage: {}, cost_usd: 0.001, duration_ms: 120, status: "done" }, session: { id: "ws_ui_1", title: "Hello IME", project: "default", model: "", claude_session_id: "c1", created_at: Date.now(), updated_at: Date.now(), total_cost_usd: 0.001, total_tokens: 50, turn_count: 1 } })}\n\n`;
        return { status: 200, ok: true, text: async () => sseText };
      }
      if (u.pathname === "/api/v1/dashboard") return mockRes(200, makeDashboard(u.searchParams));
      if (u.pathname === "/api/v1/timeseries") return mockRes(200, { ok: true, rows: [] });
      return mockRes(404, { ok: false, error: "not_found" });
    };

    const g = installGlobals(doc, {
      __CUH_CLOCK__: createFakeClock(),
      fetch: fetchMock,
      location: {
        search: "",
        href: "http://hub.test/#tab=workspace&token=hash-secret-token-999",
        pathname: "/",
        hash: "#tab=workspace&token=hash-secret-token-999",
      },
      navigator: { onLine: true },
    });

    try {
      await import(`../src/ui/app.js?wsboot=${Math.random().toString(36).slice(2)}`);
      await flush(20);

      // 1. Token was scrubbed via replaceState and never left in history.lastUrl
      assert.equal(globalThis.history.lastUrl, "/#tab=workspace");
      assert.equal(String(globalThis.history.lastUrl).includes("hash-secret-token-999"), false);

      // 2. Auto-login POST /api/auth/login fired with the hash token
      const loginCall = calls.find((c) => c.path === "/api/auth/login");
      assert.ok(loginCall, "auto-login must call /api/auth/login");
      assert.equal(loginCall.body.token, "hash-secret-token-999");

      // 3. Workspace view is active and visible; dashboard pane is hidden
      assert.equal(doc.getElementById("loginView").hidden, true);
      assert.equal(doc.getElementById("appView").hidden, false);
      assert.equal(doc.getElementById("workspacePane").hidden, false);
      assert.equal(doc.getElementById("dashboardPane").hidden, true);
      assert.equal(doc.getElementById("viewWorkspaceBtn").getAttribute("aria-selected"), "true");

      // 4. IME Enter (isComposing: true or keyCode: 229) MUST NOT send
      const input = doc.getElementById("wsInput");
      input.value = "Hello IME";
      input.dispatchEvent(new Event("keydown", { key: "Enter", isComposing: true, keyCode: 13 }));
      input.dispatchEvent(new Event("keydown", { key: "Enter", isComposing: false, keyCode: 229 }));
      await flush(10);
      assert.equal(chatCalls, 0, "IME Enter must never trigger send");

      // 5. Real Enter sends message and renders XSS payload safely as text
      input.dispatchEvent(new Event("keydown", { key: "Enter", isComposing: false, keyCode: 13 }));
      await flush(20);
      assert.equal(chatCalls, 1);
      assert.equal(doc.created.includes("img"), false, "no <img> injected from assistant output");
      assert.ok(doc.getElementById("wsTimeline").textContent.includes("<img src=x onerror=alert(1)>"));

      // 6. Clicking Analytics button switches back to dashboard and loads analytics
      doc.getElementById("viewDashboardBtn").click();
      await flush(20);
      assert.equal(doc.getElementById("workspacePane").hidden, true);
      assert.equal(doc.getElementById("dashboardPane").hidden, false);
      assert.ok(calls.some((c) => c.path === "/api/v1/dashboard"), "switching to dashboard loads analytics");
    } finally {
      await flush(10);
      g.restore();
    }
  });

  test("workspace frontend: 403 read-only session shows admin unlock banner and recovers after admin login", async () => {
    const doc = documentFromHtml(HTML);
    let isAdmin = false;
    const fetchMock = async (url, init = {}) => {
      const u = new URL(url, "http://hub.test");
      if (u.pathname === "/api/auth/status") return mockRes(200, { ok: true, authenticated: true });
      if (u.pathname === "/api/auth/login") {
        const body = JSON.parse(init.body || "{}");
        if (body.token === "promoted-admin-token") {
          isAdmin = true;
          return mockRes(200, { ok: true, authenticated: true });
        }
        return mockRes(401, { ok: false, error: "invalid_token" });
      }
      if (u.pathname.startsWith("/api/v1/workspace/")) {
        if (!isAdmin) return mockRes(403, { ok: false, error: "forbidden" });
        if (u.pathname === "/api/v1/workspace/status") {
          return mockRes(200, { ok: true, claudeBinAvailable: true, lockBusy: false, activeSessionId: "", workspaceRoot: "/workspace", models: [] });
        }
        if (u.pathname === "/api/v1/workspace/projects") {
          return mockRes(200, { ok: true, workspaceRoot: "/workspace", projects: [{ name: "default", updated_at: Date.now() }] });
        }
        if (u.pathname === "/api/v1/workspace/sessions") {
          return mockRes(200, { ok: true, sessions: [] });
        }
      }
      return mockRes(404, { ok: false, error: "not_found" });
    };

    const g = installGlobals(doc, {
      __CUH_CLOCK__: createFakeClock(),
      fetch: fetchMock,
      location: { search: "", href: "http://hub.test/#tab=workspace", pathname: "/", hash: "#tab=workspace" },
      navigator: { onLine: true },
    });
    try {
      await import(`../src/ui/app.js?wsro=${Math.random().toString(36).slice(2)}`);
      await flush(20);
      const banner = doc.getElementById("wsBanner");
      assert.equal(banner.hidden, false);
      const unlockInput = doc.getElementById("wsUnlockInput");
      assert.ok(unlockInput, "admin unlock input should be shown on 403");
      assert.equal(doc.getElementById("wsInput").disabled, true);

      // Submit admin token to unlock
      unlockInput.value = "promoted-admin-token";
      banner.querySelector("form").dispatchEvent(new Event("submit"));
      await flush(20);
      assert.equal(banner.hidden, true);
      assert.equal(doc.getElementById("wsInput").disabled, false);
    } finally {
      await flush(10);
      g.restore();
    }
  });

  test("workspace frontend: model select shows default label and dynamically renders full model IDs without blanking", async () => {
    const doc = documentFromHtml(HTML);
    const initialSelect = doc.getElementById("wsModelSelect");
    assert.ok(initialSelect.children.length >= 1, "HTML should include a non-empty fallback default option");
    assert.equal(initialSelect.children[0].getAttribute("value"), "");
    assert.ok(initialSelect.children[0].textContent.trim().length > 0);

    const sess = {
      id: "ws_model_full",
      title: "Full Model ID Test",
      project: "default",
      model: "claude-sonnet-4-5",
      claude_session_id: "c_full_1",
      created_at: Date.now(),
      updated_at: Date.now(),
      total_cost_usd: 0,
      total_tokens: 0,
      turn_count: 1,
    };
    const fetchMock = async (url) => {
      const u = new URL(url, "http://hub.test");
      if (u.pathname === "/api/auth/status") return mockRes(200, { ok: true, authenticated: true });
      if (u.pathname === "/api/v1/workspace/status") {
        return mockRes(200, { ok: true, claudeBinAvailable: true, lockBusy: false, activeSessionId: "", workspaceRoot: "/workspace", models: [] });
      }
      if (u.pathname === "/api/v1/workspace/projects") {
        return mockRes(200, { ok: true, workspaceRoot: "/workspace", projects: [{ name: "default", updated_at: Date.now() }] });
      }
      if (u.pathname === "/api/v1/workspace/sessions") {
        return mockRes(200, { ok: true, sessions: [sess] });
      }
      if (u.pathname === `/api/v1/workspace/sessions/${sess.id}`) {
        return mockRes(200, { ok: true, session: sess, messages: [] });
      }
      return mockRes(404, { ok: false, error: "not_found" });
    };

    const g = installGlobals(doc, {
      __CUH_CLOCK__: createFakeClock(),
      fetch: fetchMock,
      location: { search: "", href: "http://hub.test/#tab=workspace", pathname: "/", hash: "#tab=workspace" },
      navigator: { onLine: true },
    });
    try {
      await import(`../src/ui/app.js?wsmodel=${Math.random().toString(36).slice(2)}`);
      await flush(25);
      const sel = doc.getElementById("wsModelSelect");
      const optValues = sel.children.map((o) => o.getAttribute("value"));
      assert.ok(optValues.includes(""), "default option preserved");
      assert.ok(optValues.includes("claude-sonnet-4-5"), "full model ID must be added as an option so select never blanks");
      assert.equal(sel.value, "claude-sonnet-4-5");
      const matchedOpt = sel.children.find((o) => o.getAttribute("value") === "claude-sonnet-4-5");
      assert.equal(matchedOpt.textContent, "claude-sonnet-4-5");
    } finally {
      await flush(10);
      g.restore();
    }
  });
});

// =========================================================================
// 5. P0–P2 Audit Remediation Regression Suite
// =========================================================================

describe("workspace P0-P2 audit regressions", () => {
  test("P0-1: 0o444 read-only session.lock works without EACCES and egress-mismatch.lock enforces 503 egress_blocked", async () => {
    const h = await startWorkspaceHub();
    try {
      // Pre-create a strict 0o444 read-only session.lock simulating 0644 root:root for non-root coder
      fs.writeFileSync(h.lockFile, "root-created\n");
      fs.chmodSync(h.lockFile, 0o444);

      const st0 = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(st0.lockBusy, false, "read-only 0o444 lock file must probe as free");
      assert.equal(st0.egressBlocked, false);

      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();

      // Streaming chat under 0o444 lock MUST succeed (no 500 lock_failed)
      const okRes = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "STREAM_DELTA_TEST" }),
      });
      assert.equal(okRes.status, 200, "0o444 session.lock must lock via O_RDONLY without 500 lock_failed");
      const okFrames = parseSseAll(await okRes.text());
      assert.ok(okFrames.some((f) => f.event === "done"));

      const stAfter = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stAfter.lockBusy, false, "0o444 lock must release cleanly");

      // Engage egress-mismatch.lock -> status reports egressBlocked: true & chat returns 503 egress_blocked
      fs.writeFileSync(h.egressLockFile, "egress IP mismatch detected\n");
      const stBlocked = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stBlocked.egressBlocked, true);

      const callsBefore = h.readCalls().length;
      const blockedRes = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "Should be blocked by egress lock" }),
      });
      assert.equal(blockedRes.status, 503);
      const blockedBody = await blockedRes.json();
      assert.equal(blockedBody.ok, false);
      assert.equal(blockedBody.error, "egress_blocked");
      assert.match(blockedBody.message, /出口 IP 安全校验未通过/);
      assert.equal(h.readCalls().length, callsBefore, "claude must NOT be spawned when egressBlocked is true");

      // Clear egress-mismatch.lock -> recovers immediately
      fs.unlinkSync(h.egressLockFile);
      const stRecovered = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stRecovered.egressBlocked, false);
    } finally {
      try { fs.chmodSync(h.lockFile, 0o644); } catch {}
      await h.closeAll();
    }
  });

  test("P0-2 & P1-5: --include-partial-messages, --permission-mode, multi-step tool loop deltas, live rate_limit_event 5H/7D quotas & single-node dashboard", async () => {
    const h = await startWorkspaceHub({
      singleNodeMode: true,
      singleNodeAccountId: "node-acct-1",
      singleNodeAccountLabel: "Claude 独享工作站",
      orcaIdeBin: "/nonexistent-orca-ide-bin",
    });
    try {
      // Single-node mode starts with zero phantom us-claude-1 pending cards
      const qInit = await (await fetch(`${h.base}/api/v1/quotas`, { headers: AUTH })).json();
      assert.equal(qInit.accounts.some((a) => a.group_key === "us_fleet"), false, "no phantom us_fleet placeholder");

      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();

      // Run multi-step tool loop with explicit permissionMode = acceptEdits
      const res = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({
          sessionId: session.id,
          message: "MULTISTEP_QUOTA_TEST",
          permissionMode: "acceptEdits",
        }),
      });
      assert.equal(res.status, 200);
      const frames = parseSseAll(await res.text());
      const done = frames.find((f) => f.event === "done");
      assert.ok(done);
      assert.equal(done.data.message.thinking, "Step 1: writing report.");
      assert.equal(done.data.message.content, "Report created and verified!");
      assert.equal(done.data.message.tool_events.length, 2);
      assert.deepEqual(done.data.message.tool_events.map((x) => x.name), ["Write", "Bash"]);
      assert.ok(done.data.message.tool_events.every((x) => x.done === true));

      // Verify CLI args include --include-partial-messages and --permission-mode acceptEdits
      const calls = h.readCalls();
      assert.equal(calls.length, 1);
      assert.ok(calls[0].args.includes("--include-partial-messages"), "must pass --include-partial-messages");
      const pIdx = calls[0].args.indexOf("--permission-mode");
      assert.ok(pIdx >= 0 && calls[0].args[pIdx + 1] === "acceptEdits", "must pass --permission-mode");

      // Invalid permission mode rejected with 400
      const badPerm = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "hi", permissionMode: "evilMode" }),
      });
      assert.equal(badPerm.status, 400);

      // Live rate_limit_event automatically populated GET /api/v1/quotas with 5H=37% & 7D=14%
      const qAfter = await (await fetch(`${h.base}/api/v1/quotas`, { headers: AUTH })).json();
      const claudeCard = qAfter.accounts.find((a) => a.provider === "claude");
      assert.ok(claudeCard, "single-node live Claude quota card must appear automatically");
      assert.equal(claudeCard.five_hour_pct, 37);
      assert.equal(claudeCard.seven_day_pct, 14);
      assert.ok(claudeCard.five_hour_resets_at > 0);
      assert.ok(claudeCard.seven_day_resets_at > 0);

      // Dashboard summary automatically reflects turn tokens & cost
      const sumRes = await (await fetch(`${h.base}/api/v1/summary?range=today`, { headers: AUTH })).json();
      assert.equal(sumRes.summary.requests, 1);
      assert.equal(sumRes.summary.total_tokens, 6050);
      assert.ok(sumRes.summary.cost_usd > 0, "turn cost must appear in today's summary");

      // Single-node POST /api/v1/quotas/refresh returns friendly live_stream fallback without error
      const rfRes = await fetch(`${h.base}/api/v1/quotas/refresh`, {
        method: "POST",
        headers: JAUTH,
        body: "{}",
      });
      assert.equal(rfRes.status, 200);
      const rfBody = await rfRes.json();
      assert.equal(rfBody.ok, true);
      assert.equal(rfBody.partial, false);
      assert.equal(rfBody.hint, "live_stream");
      assert.ok(rfBody.accounts.some((a) => a.five_hour_pct === 37));
    } finally {
      await h.closeAll();
    }
  });

  test("P0-3: binary document upload (.pdf/.zip/.tar.gz), project file tree, preview, download, ZIP archive & traversal/symlink defense", async () => {
    const h = await startWorkspaceHub();
    const outsideFile = path.join(h.tmpDir, "secret-outside.txt");
    fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE_CONTENT\n");
    try {
      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();

      // Upload valid PDF -> 201
      const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "latin1");
      const upPdf = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, filename: "spec.pdf", mimeType: "application/pdf", dataBase64: pdfBytes.toString("base64") }),
      });
      assert.equal(upPdf.status, 201);
      const pdfAtt = (await upPdf.json()).attachment;
      assert.equal(pdfAtt.kind, "file");
      assert.equal(pdfAtt.mimeType, "application/pdf");

      // Upload valid ZIP -> 201
      const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      const upZip = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, filename: "bundle.zip", dataBase64: zipBytes.toString("base64") }),
      });
      assert.equal(upZip.status, 201);
      assert.equal((await upZip.json()).attachment.kind, "file");

      // Upload valid .tar.gz -> 201 (compound extension preserved)
      const gzBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]);
      const upTgz = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, filename: "src.tar.gz", dataBase64: gzBytes.toString("base64") }),
      });
      assert.equal(upTgz.status, 201);
      assert.ok((await upTgz.json()).attachment.safeName.endsWith(".tar.gz"));

      // Forged PDF (wrong magic) -> 400 invalid_file_magic
      const fakePdf = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, filename: "fake.pdf", dataBase64: Buffer.from("not a pdf").toString("base64") }),
      });
      assert.equal(fakePdf.status, 400);
      assert.equal((await fakePdf.json()).error, "invalid_file_magic");

      // Forged PNG -> still 400 invalid_image_magic
      const fakePng = await fetch(`${h.base}/api/v1/workspace/upload`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, filename: "fake.png", mimeType: "image/png", dataBase64: Buffer.from("nope").toString("base64") }),
      });
      assert.equal(fakePng.status, 400);
      assert.equal((await fakePng.json()).error, "invalid_image_magic");

      // Mock claude generates report.md, out/data.csv, chart.png inside project
      const chatRes = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "CREATE_FILES_TEST" }),
      });
      assert.equal(chatRes.status, 200);
      await chatRes.text();

      // Plant escaping symlink inside project dir
      fs.symlinkSync(outsideFile, path.join(h.workspaceRoot, "default", "evil-link.txt"));

      // List project files
      const listRes = await fetch(`${h.base}/api/v1/workspace/projects/default/files`, { headers: AUTH });
      assert.equal(listRes.status, 200);
      const listed = await listRes.json();
      const paths = listed.files.map((f) => f.path);
      assert.ok(paths.includes("report.md"));
      assert.ok(paths.includes("chart.png"));
      assert.ok(paths.includes("out"));
      assert.ok(paths.includes("out/data.csv"));
      assert.equal(paths.includes("evil-link.txt"), false, "escaping symlink must be excluded from listing");
      assert.equal(listed.files.find((f) => f.path === "report.md").previewKind, "text");
      assert.equal(listed.files.find((f) => f.path === "chart.png").previewKind, "image");

      // Preview text & image
      const prevMd = await (await fetch(`${h.base}/api/v1/workspace/projects/default/file-preview?path=report.md`, { headers: AUTH })).json();
      assert.equal(prevMd.kind, "text");
      assert.match(prevMd.content, /Revenue up 42%/);

      const prevPng = await (await fetch(`${h.base}/api/v1/workspace/projects/default/file-preview?path=chart.png`, { headers: AUTH })).json();
      assert.equal(prevPng.kind, "image");
      assert.ok(prevPng.dataUrl.startsWith("data:image/png;base64,"));

      // Single file download
      const dlRes = await fetch(`${h.base}/api/v1/workspace/projects/default/download?path=${encodeURIComponent("out/data.csv")}`, { headers: AUTH });
      assert.equal(dlRes.status, 200);
      assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");
      assert.match(dlRes.headers.get("content-disposition"), /attachment;.*filename\*=UTF-8''data\.csv/);
      assert.equal(await dlRes.text(), "k,v\nalpha,10\nbeta,20\n");

      // ZIP archive download & verify contents via python3 zipfile
      const zipRes = await fetch(`${h.base}/api/v1/workspace/projects/default/archive.zip`, { headers: AUTH });
      assert.equal(zipRes.status, 200);
      assert.equal(zipRes.headers.get("content-type"), "application/zip");
      assert.equal(zipRes.headers.get("x-content-type-options"), "nosniff");
      const zipBuf = Buffer.from(await zipRes.arrayBuffer());
      const tmpZip = path.join(h.tmpDir, "downloaded.zip");
      fs.writeFileSync(tmpZip, zipBuf);
      const inspectPy = [
        "import json, sys, zipfile",
        "with zipfile.ZipFile(sys.argv[1], 'r') as z:",
        "    names = sorted(z.namelist())",
        "    out = {'names': names, 'csv': z.read('out/data.csv').decode('utf-8'), 'md': z.read('report.md').decode('utf-8')}",
        "    print(json.dumps(out))",
      ].join("\n");
      const inspected = spawnSync("/usr/bin/python3", ["-c", inspectPy, tmpZip], { encoding: "utf8" });
      assert.equal(inspected.status, 0, inspected.stderr);
      const zipInfo = JSON.parse(inspected.stdout);
      assert.deepEqual(zipInfo.names, ["chart.png", "out/data.csv", "report.md"]);
      assert.equal(zipInfo.names.includes("evil-link.txt"), false, "symlink must never enter ZIP archive");
      assert.equal(zipInfo.csv, "k,v\nalpha,10\nbeta,20\n");
      assert.match(zipInfo.md, /Quarterly Report/);

      // Security: ../ traversal & symlink access blocked on preview/download/files/archive
      for (const badUrl of [
        "/api/v1/workspace/projects/default/file-preview?path=../secret-outside.txt",
        "/api/v1/workspace/projects/default/download?path=../secret-outside.txt",
        "/api/v1/workspace/projects/default/file-preview?path=evil-link.txt",
        "/api/v1/workspace/projects/default/download?path=evil-link.txt",
        "/api/v1/workspace/projects/default/files?subpath=../etc",
        "/api/v1/workspace/projects/default/archive.zip?subpath=../etc",
      ]) {
        const r = await fetch(`${h.base}${badUrl}`, { headers: AUTH });
        assert.ok(r.status === 400 || r.status === 403, `${badUrl} must be blocked (got ${r.status})`);
      }
    } finally {
      await h.closeAll();
    }
  });

  test("P1-4: F5 client disconnect does NOT kill background claude; GET /sessions/:id/stream catches up snapshot + live deltas until done", async () => {
    const h = await startWorkspaceHub();
    try {
      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();

      // Start slow turn and abort client HTTP connection right after receiving first prefix
      const ac = new AbortController();
      const chatResp = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "RECONNECT_STREAM_TEST" }),
        signal: ac.signal,
      });
      assert.equal(chatResp.status, 200);
      const reader = chatResp.body.getReader();
      const dec = new TextDecoder();
      let initialChunk = "";
      while (!initialChunk.includes("Prefix-Part-1")) {
        const { value, done } = await reader.read();
        if (done) break;
        initialChunk += dec.decode(value, { stream: true });
      }
      assert.match(initialChunk, /Prefix-Part-1/);

      // Simulate F5 refresh: forcefully disconnect initial SSE client
      ac.abort();
      await reader.cancel().catch(() => {});

      // Wait briefly and confirm background run is STILL alive (not killed!)
      await new Promise((r) => setTimeout(r, 60));
      const stMid = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stMid.lockBusy, true, "disconnecting HTTP client must NOT kill running claude");
      assert.equal(stMid.activeSessionId, session.id);

      // Reconnect via GET /api/v1/workspace/sessions/:id/stream and chase to completion
      const streamRes = await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}/stream`, { headers: AUTH });
      assert.equal(streamRes.status, 200);
      const reFrames = parseSseAll(await streamRes.text());
      const snap = reFrames.find((f) => f.event === "snapshot");
      assert.ok(snap, "reconnect stream must send initial snapshot");
      assert.match(snap.data.content, /Prefix-Part-1/);
      const suffixText = reFrames.filter((f) => f.event === "text").map((f) => f.data.delta).join("");
      assert.match(suffixText, /Suffix-Part-2!/);
      const done = reFrames.find((f) => f.event === "done");
      assert.ok(done, "reconnect stream must receive final done event");
      assert.equal(done.data.message.content, "Prefix-Part-1 Suffix-Part-2!");

      // Verify DB persisted final message and lock is now free
      const detail = await (await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, { headers: AUTH })).json();
      assert.equal(detail.messages.at(-1).status, "done");
      assert.equal(detail.messages.at(-1).content, "Prefix-Part-1 Suffix-Part-2!");
      const stDone = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(stDone.lockBusy, false);
    } finally {
      await h.closeAll();
    }
  });

  test("P1-4: startup heals crashed leftover status='streaming' messages to 'interrupted'", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-heal-"));
    const dbPath = path.join(tmpDir, "hub.db");
    try {
      const seed = openUsageDb(dbPath);
      seed.createWorkspaceSession({ id: "ws_crashed_1", title: "Crash Test", project: "default", model: "", now: Date.now() });
      seed.insertWorkspaceMessage({
        id: "msg_orphan_1",
        session_id: "ws_crashed_1",
        role: "assistant",
        content: "partial before crash",
        status: "streaming",
        created_at: Date.now(),
      });
      seed.close();

      const hub = createUsageHubServer({
        dbPath,
        ingestToken: ADMIN_TOKEN,
        scanIntervalMs: 0,
        refreshEnv: {},
        workspaceRoot: path.join(tmpDir, "workspaces"),
        sessionLockFile: path.join(tmpDir, "session.lock"),
      });
      try {
        const msgs = hub.store.listWorkspaceMessages("ws_crashed_1");
        assert.equal(msgs.length, 1);
        assert.equal(msgs[0].status, "interrupted");
      } finally {
        await hub.close(300);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("P0-2: turn timeout watchdog kills hung child, releases session.lock, and marks message status='timeout'", async () => {
    // Warm up the freshly written script once (avoids macOS XProtect first-exec scan >300ms).
    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-hang-"));
    const hangBin = path.join(tmpBinDir, "mock-claude-hang");
    fs.writeFileSync(
      hangBin,
      `#!/bin/sh
if [ "$1" = "--warmup" ]; then exit 0; fi
/bin/echo '{"type":"system","subtype":"init","session_id":"claude-timeout-1","model":"claude-sonnet-4-5"}'
/bin/echo '{"type":"assistant","message":{"id":"m_to","content":[{"type":"text","text":"Partial reply before timeout..."}]}}'
exec sleep 30
`,
      { mode: 0o755 },
    );
    spawnSync(hangBin, ["--warmup"]);
    const h = await startWorkspaceHub({ claudeBin: hangBin, workspaceTurnTimeoutMs: 300 });
    try {
      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();

      const res = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "HANG_TEST" }),
      });
      assert.equal(res.status, 200);
      const frames = parseSseAll(await res.text());
      const timeoutEv = frames.find((f) => f.event === "timeout");
      assert.ok(timeoutEv, "must emit timeout SSE event");
      assert.equal(timeoutEv.data.message.status, "timeout");
      assert.match(timeoutEv.data.message.content, /Partial reply before timeout/);

      const st = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: AUTH })).json();
      assert.equal(st.lockBusy, false, "timeout watchdog must release session.lock");
      const detail = await (await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, { headers: AUTH })).json();
      assert.equal(detail.messages.at(-1).status, "timeout");
      assert.match(detail.messages.at(-1).content, /Partial reply before timeout/);
    } finally {
      await h.closeAll();
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }
  });

  test("P1-5: single-node local ~/.claude/projects incremental scan ingests JSONL without double-counting", async () => {
    const tmpLocal = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-local-"));
    const projDir = path.join(tmpLocal, ".claude", "projects", "-workspace-demo");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpLocal, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "node@example.com", organizationType: "claude_max" } }),
    );
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(projDir, "claude-sess-local-1.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: nowIso,
        cwd: "/workspace/demo",
        requestId: "req_local_1",
        message: {
          id: "m_step1",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 },
        },
      }) + "\n",
    );
    const h = await startWorkspaceHub({
      singleNodeMode: true,
      claudeHomeDir: tmpLocal,
      localClaudeProjectsDir: path.join(tmpLocal, ".claude", "projects"),
    });
    try {
      const sum1 = await (await fetch(`${h.base}/api/v1/summary?range=today`, { headers: AUTH })).json();
      assert.equal(sum1.summary.requests, 1, "local ~/.claude/projects JSONL auto-ingested on startup");
      assert.equal(sum1.summary.total_tokens, 4200);

      // Running a workspace turn whose assistant message id matches m_step1 must NOT double-bill
      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: JAUTH,
          body: JSON.stringify({ project: "default" }),
        })
      ).json();
      const chatRes = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: JAUTH,
        body: JSON.stringify({ sessionId: session.id, message: "MULTISTEP_QUOTA_TEST" }),
      });
      assert.equal(chatRes.status, 200);
      await chatRes.text();

      const sum2 = await (await fetch(`${h.base}/api/v1/summary?range=today`, { headers: AUTH })).json();
      assert.equal(sum2.summary.requests, 1, "must not double-count turn already ingested from local JSONL");
    } finally {
      await h.closeAll();
      fs.rmSync(tmpLocal, { recursive: true, force: true });
    }
  });

  test("P1-4 & P0-3 frontend: #token= retries transient tunnel errors, remembers active view, confirms delete, and opens files drawer", async () => {
    const doc = documentFromHtml(HTML);
    let loginAttempts = 0;
    let deleteCalls = 0;
    const sess = {
      id: "ws_del_1",
      title: "Important Session",
      project: "default",
      model: "",
      claude_session_id: "",
      created_at: Date.now(),
      updated_at: Date.now(),
      total_cost_usd: 0,
      total_tokens: 0,
      turn_count: 0,
    };
    const fetchMock = async (url, init = {}) => {
      const u = new URL(url, "http://hub.test");
      if (u.pathname === "/api/auth/login") {
        loginAttempts += 1;
        if (loginAttempts < 3) throw new Error("tunnel_not_ready");
        const body = JSON.parse(init.body || "{}");
        assert.equal(body.token, "retry-boot-secret");
        return mockRes(200, { ok: true, authenticated: true });
      }
      if (u.pathname === "/api/auth/status") return mockRes(200, { ok: true, authenticated: true });
      if (u.pathname === "/api/v1/workspace/status") {
        return mockRes(200, {
          ok: true,
          claudeBinAvailable: true,
          lockBusy: false,
          egressBlocked: false,
          activeSessionId: "",
          workspaceRoot: "/workspace",
          models: [],
          defaultPermissionMode: "bypassPermissions",
          permissionModes: ["bypassPermissions", "acceptEdits", "plan"],
        });
      }
      if (u.pathname === "/api/v1/workspace/projects") {
        return mockRes(200, { ok: true, workspaceRoot: "/workspace", projects: [{ name: "default", updated_at: Date.now() }] });
      }
      if (u.pathname === "/api/v1/workspace/projects/default/files") {
        return mockRes(200, {
          ok: true,
          project: "default",
          subpath: "",
          files: [{ path: "hello.md", name: "hello.md", kind: "file", size: 12, mtimeMs: Date.now(), previewKind: "text" }],
          truncated: false,
        });
      }
      if (u.pathname === "/api/v1/workspace/projects/default/file-preview") {
        return mockRes(200, {
          ok: true,
          project: "default",
          path: "hello.md",
          name: "hello.md",
          kind: "text",
          mimeType: "text/plain; charset=utf-8",
          size: 12,
          content: "# Hello File",
          dataUrl: "",
        });
      }
      if (u.pathname === "/api/v1/workspace/sessions") {
        return mockRes(200, { ok: true, sessions: deleteCalls > 0 ? [] : [sess] });
      }
      if (u.pathname === `/api/v1/workspace/sessions/${sess.id}` && (init.method || "GET") === "GET") {
        return mockRes(200, { ok: true, session: sess, messages: [] });
      }
      if (u.pathname === `/api/v1/workspace/sessions/${sess.id}` && init.method === "DELETE") {
        deleteCalls += 1;
        return mockRes(200, { ok: true, deleted: sess.id });
      }
      return mockRes(404, { ok: false, error: "not_found" });
    };

    const g = installGlobals(doc, {
      __CUH_CLOCK__: createFakeClock(),
      __CUH_BOOT_RETRY_DELAYS__: [1, 1, 1, 1, 1],
      fetch: fetchMock,
      location: {
        search: "",
        href: "http://hub.test/#tab=workspace&token=retry-boot-secret",
        pathname: "/",
        hash: "#tab=workspace&token=retry-boot-secret",
      },
      navigator: { onLine: true },
    });

    try {
      await import(`../src/ui/app.js?wsretry=${Math.random().toString(36).slice(2)}`);
      await new Promise((r) => setTimeout(r, 40));
      await flush(25);

      // 1. Retried after 2 transient failures and logged in with memory-held pendingBootToken
      assert.equal(loginAttempts, 3, "boot login must retry with in-memory token after address bar scrub");
      assert.equal(String(globalThis.history.lastUrl).includes("retry-boot-secret"), false);
      assert.equal(doc.getElementById("workspacePane").hidden, false);

      // 2. Persisted view preference in localStorage
      const savedPrefs = JSON.parse(globalThis.localStorage.getItem("cuh.prefs.v2") || "{}");
      assert.equal(savedPrefs.view, "workspace");

      // 3. Files drawer toggle + inline preview
      const filesBtn = doc.getElementById("wsFilesToggleBtn");
      assert.match(doc.getElementById("wsFilesToggleLabel").textContent, /1/);
      filesBtn.click();
      await flush(15);
      assert.equal(doc.getElementById("wsFilesDrawer").hidden, false);
      const openBtn = doc.getElementById("wsFilesList").querySelector(".ws-file-open");
      assert.ok(openBtn, "previewable file button should be rendered");
      openBtn.click();
      await flush(15);
      assert.equal(doc.getElementById("wsFilePreview").hidden, false);
      assert.ok(doc.getElementById("wsFilePreview").textContent.includes("# Hello File"));

      // 4. Delete button requires inline confirmation before calling DELETE
      const trashBtn = doc.getElementById("wsSessionList").querySelector(".ws-icon-danger");
      assert.ok(trashBtn);
      trashBtn.click();
      await flush(10);
      assert.equal(deleteCalls, 0, "first click must NOT immediately delete session");
      const confirmBtn = doc.getElementById("wsSessionList").querySelector(".ws-del-confirm-btn");
      assert.ok(confirmBtn, "inline delete confirmation button must appear");
      confirmBtn.click();
      await flush(15);
      assert.equal(deleteCalls, 1, "confirm click executes DELETE");
    } finally {
      await flush(10);
      g.restore();
    }
  });
});

// =========================================================================
// 6. RBAC Least-Privilege Matrix, 30s Single-Use OTC, & Two-Turn Recovery
// =========================================================================

describe("RBAC least-privilege hardening, 30s single-use OTC redeem, and two-turn long stream recovery", () => {
  const INGEST_TOK = "rbac-ingest-only-token-0123456789";
  const WORKSPACE_TOK = "rbac-workspace-cust-token-01234567";
  const DASH_ADMIN_TOK = "rbac-dashboard-admin-token-0123456";

  test("full RBAC matrix: ingestToken defaults to ingest, workspaceToken allows workspace+read+quota-refresh but blocks admin, admin allows all", async () => {
    const h = await startWorkspaceHub({
      ingestToken: INGEST_TOK,
      workspaceToken: WORKSPACE_TOK,
      dashboardToken: DASH_ADMIN_TOK,
      singleNodeMode: true,
    });
    try {
      const H_INGEST = { Authorization: `Bearer ${INGEST_TOK}`, "Content-Type": "application/json" };
      const H_WS = { Authorization: `Bearer ${WORKSPACE_TOK}`, "Content-Type": "application/json" };
      const H_ADMIN = { Authorization: `Bearer ${DASH_ADMIN_TOK}`, "Content-Type": "application/json" };

      // Create a DB read-only token and a DB workspace token via admin
      const readTokRes = await fetch(`${h.base}/api/v1/tokens`, {
        method: "POST",
        headers: H_ADMIN,
        body: JSON.stringify({ role: "read", name: "matrix-read" }),
      });
      assert.equal(readTokRes.status, 201);
      const { token: READ_TOK } = await readTokRes.json();
      const H_READ = { Authorization: `Bearer ${READ_TOK}`, "Content-Type": "application/json" };

      const dbWsRes = await fetch(`${h.base}/api/v1/tokens`, {
        method: "POST",
        headers: H_ADMIN,
        body: JSON.stringify({ role: "workspace", name: "matrix-db-workspace" }),
      });
      assert.equal(dbWsRes.status, 201);
      const { token: DB_WS_TOK, record: dbWsRec } = await dbWsRes.json();
      assert.equal(dbWsRec.role, "workspace");

      // 1. ingestToken: POST /api/v1/ingest -> 200; dashboard/workspace/admin/login -> 403/401
      const ingOk = await fetch(`${h.base}/api/v1/ingest`, {
        method: "POST",
        headers: H_INGEST,
        body: JSON.stringify({ events: [{ input_tokens: 10, output_tokens: 5, raw_model: "claude-sonnet-4-5", request_id: "rbac-ing-1" }] }),
      });
      assert.equal(ingOk.status, 200);

      for (const [method, ep, body] of [
        ["GET", "/api/v1/workspace/status"],
        ["POST", "/api/v1/workspace/chat", { sessionId: "ws_x", message: "hi" }],
        ["GET", "/api/v1/tokens"],
        ["POST", "/api/v1/tokens", { role: "read" }],
        ["GET", "/api/v1/summary"],
        ["GET", "/api/v1/dashboard"],
        ["GET", "/api/v1/audit"],
        ["GET", "/api/v1/onboarding"],
        ["POST", "/api/v1/quotas/refresh", {}],
      ]) {
        const r = await fetch(`${h.base}${ep}`, { method, headers: H_INGEST, ...(body ? { body: JSON.stringify(body) } : {}) });
        assert.equal(r.status, 403, `ingestToken must get 403 on ${method} ${ep}`);
      }

      const ingLogin = await fetch(`${h.base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: INGEST_TOK }),
      });
      assert.ok(ingLogin.status === 401 || ingLogin.status === 403, `ingestToken login must be rejected, got ${ingLogin.status}`);
      assert.equal(ingLogin.headers.get("set-cookie"), null);

      const ingOtc = await fetch(`${h.base}/api/auth/one-time-code`, {
        method: "POST",
        headers: H_INGEST,
        body: "{}",
      });
      assert.equal(ingOtc.status, 403, "ingestToken must be forbidden from minting web OTC");

      // 2. workspaceToken: workspace/* + summary + dashboard + quotas/refresh -> 200; admin + ingest -> 403
      const wsStat = await fetch(`${h.base}/api/v1/workspace/status`, { headers: H_WS });
      assert.equal(wsStat.status, 200);
      const wsSum = await fetch(`${h.base}/api/v1/summary`, { headers: H_WS });
      assert.equal(wsSum.status, 200);
      const wsDash = await fetch(`${h.base}/api/v1/dashboard`, { headers: H_WS });
      assert.equal(wsDash.status, 200);
      const wsQuota = await fetch(`${h.base}/api/v1/quotas/refresh`, { method: "POST", headers: H_WS, body: "{}" });
      assert.equal(wsQuota.status, 200);

      const wsSessCreate = await fetch(`${h.base}/api/v1/workspace/sessions`, {
        method: "POST",
        headers: H_WS,
        body: JSON.stringify({ project: "default", title: "Customer Session" }),
      });
      assert.equal(wsSessCreate.status, 201);

      for (const [method, ep, body] of [
        ["GET", "/api/v1/tokens"],
        ["POST", "/api/v1/tokens", { role: "admin" }],
        ["DELETE", `/api/v1/tokens/${dbWsRec.id}`],
        ["GET", "/api/v1/audit"],
        ["GET", "/api/v1/audit/verify"],
        ["GET", "/api/v1/onboarding"],
        ["POST", "/api/v1/rescan", {}],
        ["POST", "/api/v1/sync-fleet", {}],
        ["POST", "/api/v1/ingest", { events: [] }],
      ]) {
        const r = await fetch(`${h.base}${ep}`, { method, headers: H_WS, ...(body ? { body: JSON.stringify(body) } : {}) });
        assert.equal(r.status, 403, `workspaceToken must get 403 on ${method} ${ep}`);
      }

      // Login with workspaceToken returns role: "workspace" and cookie preserves workspace role (NOT admin)
      const wsLogin = await fetch(`${h.base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: WORKSPACE_TOK }),
      });
      assert.equal(wsLogin.status, 200);
      const wsLoginJson = await wsLogin.json();
      assert.equal(wsLoginJson.role, "workspace");
      const wsCookie = wsLogin.headers.get("set-cookie").split(";")[0];

      const wsAuthSt = await (await fetch(`${h.base}/api/auth/status`, { headers: { Cookie: wsCookie } })).json();
      assert.deepEqual(wsAuthSt, { ok: true, authenticated: true, role: "workspace" });
      assert.equal((await fetch(`${h.base}/api/v1/workspace/status`, { headers: { Cookie: wsCookie } })).status, 200);
      assert.equal((await fetch(`${h.base}/api/v1/tokens`, { headers: { Cookie: wsCookie } })).status, 403);
      assert.equal((await fetch(`${h.base}/api/v1/onboarding`, { headers: { Cookie: wsCookie } })).status, 403);

      // DB workspace token works on workspace and is blocked on admin; revoking it kills its session
      const dbWsLogin = await fetch(`${h.base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: DB_WS_TOK }),
      });
      assert.equal(dbWsLogin.status, 200);
      assert.equal((await dbWsLogin.json()).role, "workspace");
      const dbWsCookie = dbWsLogin.headers.get("set-cookie").split(";")[0];
      assert.equal((await fetch(`${h.base}/api/v1/workspace/status`, { headers: { Cookie: dbWsCookie } })).status, 200);
      assert.equal((await fetch(`${h.base}/api/v1/tokens`, { headers: { Cookie: dbWsCookie } })).status, 403);

      // 3. readToken: summary -> 200, workspace + quotas/refresh + admin -> 403
      assert.equal((await fetch(`${h.base}/api/v1/summary`, { headers: H_READ })).status, 200);
      assert.equal((await fetch(`${h.base}/api/auth/status`, { headers: H_READ })).status, 200);
      assert.equal((await (await fetch(`${h.base}/api/auth/status`, { headers: H_READ })).json()).role, "read");
      assert.equal((await fetch(`${h.base}/api/v1/workspace/status`, { headers: H_READ })).status, 403);
      assert.equal((await fetch(`${h.base}/api/v1/quotas/refresh`, { method: "POST", headers: H_READ, body: "{}" })).status, 403);
      assert.equal((await fetch(`${h.base}/api/v1/tokens`, { headers: H_READ })).status, 403);

      // 4. dashboardToken (admin): all endpoints -> 200
      for (const [method, ep, body] of [
        ["GET", "/api/v1/workspace/status"],
        ["GET", "/api/v1/summary"],
        ["POST", "/api/v1/quotas/refresh", {}],
        ["GET", "/api/v1/tokens"],
        ["GET", "/api/v1/audit"],
        ["GET", "/api/v1/audit/verify"],
        ["GET", "/api/v1/onboarding"],
        ["POST", "/api/v1/ingest", { events: [] }],
      ]) {
        const r = await fetch(`${h.base}${ep}`, { method, headers: H_ADMIN, ...(body ? { body: JSON.stringify(body) } : {}) });
        assert.equal(r.status, 200, `dashboardToken (admin) must get 200 on ${method} ${ep}`);
      }
      assert.equal((await (await fetch(`${h.base}/api/auth/status`, { headers: H_ADMIN })).json()).role, "admin");
    } finally {
      await h.closeAll();
    }
  });

  test("ingestToken with only workspaceToken (no dashboardToken) defaults to ingest; explicit ingestTokenRole=admin stays compatible", async () => {
    // 1. INGEST_TOKEN + WORKSPACE_TOKEN (no DASHBOARD_TOKEN): ingestToken MUST default to ingest
    const h1 = await startWorkspaceHub({
      ingestToken: INGEST_TOK,
      workspaceToken: WORKSPACE_TOK,
      dashboardToken: "",
    });
    try {
      const rIng = await fetch(`${h1.base}/api/v1/workspace/status`, { headers: { Authorization: `Bearer ${INGEST_TOK}` } });
      assert.equal(rIng.status, 403, "ingestToken must be downgraded to ingest when workspaceToken is distinct");
      const rWs = await fetch(`${h1.base}/api/v1/workspace/status`, { headers: { Authorization: `Bearer ${WORKSPACE_TOK}` } });
      assert.equal(rWs.status, 200);
      const rWsAdmin = await fetch(`${h1.base}/api/v1/tokens`, { headers: { Authorization: `Bearer ${WORKSPACE_TOK}` } });
      assert.equal(rWsAdmin.status, 403);
    } finally {
      await h1.closeAll();
    }

    // 2. Explicit ingestTokenRole: "admin" keeps admin power even with distinct dashboardToken
    const h2 = await startWorkspaceHub({
      ingestToken: INGEST_TOK,
      dashboardToken: DASH_ADMIN_TOK,
      ingestTokenRole: "admin",
    });
    try {
      const rAdmin = await fetch(`${h2.base}/api/v1/tokens`, { headers: { Authorization: `Bearer ${INGEST_TOK}` } });
      assert.equal(rAdmin.status, 200);
    } finally {
      await h2.closeAll();
    }

    // 3. Pre-existing SQLite DB created with old CHECK (role IN ('read','ingest','admin')) upgrades seamlessly to accept 'workspace'
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cuh-rbac-mig-"));
    const dbPath = path.join(tmpDir, "legacy.db");
    try {
      const db = openUsageDb(dbPath);
      db.db.exec(`
        CREATE TABLE api_tokens (
          id TEXT PRIMARY KEY,
          prefix TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL DEFAULT '',
          role TEXT NOT NULL CHECK (role IN ('read', 'ingest', 'admin')),
          allowed_devices TEXT NOT NULL DEFAULT '[]',
          allowed_providers TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          created_by TEXT NOT NULL DEFAULT '',
          expires_at INTEGER NOT NULL DEFAULT 0,
          revoked_at INTEGER NOT NULL DEFAULT 0,
          last_used_at INTEGER NOT NULL DEFAULT 0
        );
      `);
      db.close();
      const hub = createUsageHubServer({
        dbPath,
        ingestToken: DASH_ADMIN_TOK,
        scanIntervalMs: 0,
        refreshEnv: {},
        workspaceRoot: path.join(tmpDir, "ws"),
        sessionLockFile: path.join(tmpDir, "session.lock"),
      });
      try {
        const created = hub.tokens.create({ role: "workspace", name: "post-migration", expiresAt: 0, devices: [], providers: [] }, "test");
        assert.equal(created.record.role, "workspace");
      } finally {
        await hub.close(300);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("30s single-use one-time code: issue -> redeem 302 + HttpOnly cookie -> workspace 200 / admin 403 -> replay 401 -> expiry 401 -> cap 64", async () => {
    const h = await startWorkspaceHub({
      ingestToken: INGEST_TOK,
      workspaceToken: WORKSPACE_TOK,
      dashboardToken: DASH_ADMIN_TOK,
    });
    try {
      // 1. Mint OTC using workspaceToken via Authorization header
      const issueRes = await fetch(`${h.base}/api/auth/one-time-code`, {
        method: "POST",
        headers: { Authorization: `Bearer ${WORKSPACE_TOK}`, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(issueRes.status, 200);
      const issued = await issueRes.json();
      assert.equal(issued.ok, true);
      assert.equal(issued.expiresInSec, 30);
      assert.match(issued.code, /^[A-Za-z0-9_-]{32}$/);
      assert.equal(issued.redeemPath, `/api/auth/redeem?code=${issued.code}&tab=workspace`);

      // 2. Redeem once -> 302 Location: /#tab=workspace + HttpOnly cuh_session + no-store + no-referrer
      const redeem1 = await fetch(`${h.base}${issued.redeemPath}`, { redirect: "manual" });
      assert.equal(redeem1.status, 302);
      assert.equal(redeem1.headers.get("location"), "/#tab=workspace");
      assert.equal(redeem1.headers.get("cache-control"), "no-store");
      assert.equal(redeem1.headers.get("referrer-policy"), "no-referrer");
      const setCookie = redeem1.headers.get("set-cookie") || "";
      assert.match(setCookie, /^cuh_session=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);
      assert.match(setCookie, /Path=\//i);
      const cookie = setCookie.split(";")[0];

      // 3. Session cookie works on /api/auth/status (role: workspace) & /api/v1/workspace/status (200), blocked on admin (403)
      const st = await (await fetch(`${h.base}/api/auth/status`, { headers: { Cookie: cookie } })).json();
      assert.deepEqual(st, { ok: true, authenticated: true, role: "workspace" });
      assert.equal((await fetch(`${h.base}/api/v1/workspace/status`, { headers: { Cookie: cookie } })).status, 200);
      assert.equal((await fetch(`${h.base}/api/v1/tokens`, { headers: { Cookie: cookie } })).status, 403);
      assert.equal((await fetch(`${h.base}/api/v1/onboarding`, { headers: { Cookie: cookie } })).status, 403);

      // 4. Immediate second replay MUST return 401 and MUST NOT set any cookie
      const replayJson = await fetch(`${h.base}${issued.redeemPath}`, { redirect: "manual" });
      assert.equal(replayJson.status, 401);
      assert.equal(replayJson.headers.get("set-cookie"), null);
      assert.equal(replayJson.headers.get("cache-control"), "no-store");
      assert.equal((await replayJson.json()).ok, false);

      // Browser HTML replay also gets 401 without cookie and with nonce CSP
      const replayHtml = await fetch(`${h.base}${issued.redeemPath}`, {
        redirect: "manual",
        headers: { Accept: "text/html,application/xhtml+xml" },
      });
      assert.equal(replayHtml.status, 401);
      assert.equal(replayHtml.headers.get("set-cookie"), null);
      assert.match(replayHtml.headers.get("content-type") || "", /^text\/html/);
      assert.match(replayHtml.headers.get("content-security-policy") || "", /nonce-/);

      // 5. JSON body token + tab whitelist (dashboard allowed; open-redirect payload neutralized to workspace)
      const issueDash = await (
        await fetch(`${h.base}/api/auth/one-time-code`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: WORKSPACE_TOK, tab: "dashboard" }),
        })
      ).json();
      assert.equal(issueDash.redeemPath, `/api/auth/redeem?code=${issueDash.code}&tab=dashboard`);
      const rdDash = await fetch(`${h.base}${issueDash.redeemPath}`, { redirect: "manual" });
      assert.equal(rdDash.status, 302);
      assert.equal(rdDash.headers.get("location"), "/#tab=dashboard");

      const issueEvil = await (
        await fetch(`${h.base}/api/auth/one-time-code`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: WORKSPACE_TOK }),
        })
      ).json();
      const rdEvil = await fetch(`${h.base}/api/auth/redeem?code=${issueEvil.code}&tab=//evil.example`, { redirect: "manual" });
      assert.equal(rdEvil.status, 302);
      assert.equal(rdEvil.headers.get("location"), "/#tab=workspace");
    } finally {
      await h.closeAll();
    }

    // 6. Expiry & 64-entry memory cap test
    const hShort = await startWorkspaceHub({
      ingestToken: INGEST_TOK,
      workspaceToken: WORKSPACE_TOK,
      dashboardToken: DASH_ADMIN_TOK,
      otcTtlMs: 80,
    });
    try {
      const expOtc = await (
        await fetch(`${hShort.base}/api/auth/one-time-code`, {
          method: "POST",
          headers: { Authorization: `Bearer ${WORKSPACE_TOK}`, "Content-Type": "application/json" },
          body: "{}",
        })
      ).json();
      await new Promise((r) => setTimeout(r, 120));
      const rdExp = await fetch(`${hShort.base}${expOtc.redeemPath}`, { redirect: "manual" });
      assert.equal(rdExp.status, 401, "expired OTC must return 401");
      assert.equal(rdExp.headers.get("set-cookie"), null);
    } finally {
      await hShort.closeAll();
    }

    // Cap of 64 unexpired codes (use separate XFF IPs with trusted loopback proxy to avoid per-IP 30/5m rate limit)
    const hCap = await startWorkspaceHub({
      ingestToken: INGEST_TOK,
      workspaceToken: WORKSPACE_TOK,
      dashboardToken: DASH_ADMIN_TOK,
      trustProxy: "loopback",
    });
    try {
      const codes = [];
      for (let i = 0; i < 66; i++) {
        const res = await fetch(`${hCap.base}/api/auth/one-time-code`, {
          method: "POST",
          headers: { Authorization: `Bearer ${WORKSPACE_TOK}`, "Content-Type": "application/json", "X-Forwarded-For": `10.99.0.${i + 1}` },
          body: "{}",
        });
        assert.equal(res.status, 200);
        codes.push((await res.json()).code);
      }
      // First 2 codes evicted when 65th and 66th were inserted; last code still valid
      const rOld = await fetch(`${hCap.base}/api/auth/redeem?code=${codes[0]}`, { redirect: "manual", headers: { "X-Forwarded-For": "10.99.1.1" } });
      assert.equal(rOld.status, 401, "oldest code beyond 64 cap must be evicted");
      const rNewest = await fetch(`${hCap.base}/api/auth/redeem?code=${codes[65]}`, { redirect: "manual", headers: { "X-Forwarded-For": "10.99.1.2" } });
      assert.equal(rNewest.status, 302, "newest code within 64 cap must succeed");
    } finally {
      await hCap.closeAll();
    }
  });

  test("workspace role frontend: dashboard + workspace + quota refresh work with zero 403 banners while data-admin-only is hidden", async () => {
    const doc = documentFromHtml(HTML);
    const adminEl = doc.createElement("div");
    adminEl.setAttribute("data-admin-only", "1");
    doc.body.appendChild(adminEl);

    const fetchMock = async (url) => {
      const u = new URL(url, "http://hub.test");
      if (u.pathname === "/api/auth/status") return mockRes(200, { ok: true, authenticated: true, role: "workspace" });
      if (u.pathname === "/api/v1/workspace/status") {
        return mockRes(200, { ok: true, claudeBinAvailable: true, lockBusy: false, egressBlocked: false, activeSessionId: "", workspaceRoot: "/workspace", models: [] });
      }
      if (u.pathname === "/api/v1/workspace/projects") {
        return mockRes(200, { ok: true, workspaceRoot: "/workspace", projects: [{ name: "default", updated_at: Date.now() }] });
      }
      if (u.pathname === "/api/v1/workspace/sessions") return mockRes(200, { ok: true, sessions: [] });
      if (u.pathname === "/api/v1/dashboard") return mockRes(200, makeDashboard(u.searchParams));
      if (u.pathname === "/api/v1/timeseries") return mockRes(200, { ok: true, rows: [] });
      return mockRes(404, { ok: false, error: "not_found" });
    };
    const g = installGlobals(doc, {
      __CUH_CLOCK__: createFakeClock(),
      fetch: fetchMock,
      location: { search: "", href: "http://hub.test/#tab=workspace", pathname: "/", hash: "#tab=workspace" },
      navigator: { onLine: true },
    });
    try {
      await import(`../src/ui/app.js?wsrole=${Math.random().toString(36).slice(2)}`);
      await flush(25);
      assert.equal(doc.documentElement.dataset.authRole, "workspace");
      assert.equal(adminEl.hidden, true, "admin-only UI entry must be hidden for workspace role");
      assert.equal(doc.getElementById("wsBanner").hidden, true, "no 403 error banner for workspace role");
      assert.equal(doc.getElementById("wsInput").disabled, false);
      assert.equal(doc.getElementById("quotaRefreshBtn").hidden, false);
      assert.equal(doc.getElementById("quotaRefreshBtn").disabled, false);
    } finally {
      await flush(10);
      g.restore();
    }
  });

  test("two-turn long streaming conversation + mid-turn browser refresh disconnect & SSE catch-up preserves all 4 messages intact", async () => {
    const h = await startWorkspaceHub({
      ingestToken: INGEST_TOK,
      workspaceToken: WORKSPACE_TOK,
      dashboardToken: DASH_ADMIN_TOK,
    });
    try {
      const H_WS = { Authorization: `Bearer ${WORKSPACE_TOK}`, "Content-Type": "application/json" };
      const H_WS_GET = { Authorization: `Bearer ${WORKSPACE_TOK}` };

      // Create session using customer workspaceToken
      const { session } = await (
        await fetch(`${h.base}/api/v1/workspace/sessions`, {
          method: "POST",
          headers: H_WS,
          body: JSON.stringify({ project: "default", title: "Two-Turn Long Stream" }),
        })
      ).json();

      // -------- Turn 1: >= 8 delta chunks + thinking + Write tool_use/tool_result -> done + claude_session_id --------
      const expectedT1 = Array.from({ length: 10 }, (_, i) => `[T1-CHUNK-${i + 1}] `).join("");
      const turn1Res = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: H_WS,
        body: JSON.stringify({ sessionId: session.id, message: "TWO_TURN_LONG_TURN1: build artifact" }),
      });
      assert.equal(turn1Res.status, 200);
      const t1Frames = parseSseAll(await turn1Res.text());
      const t1TextFrames = t1Frames.filter((f) => f.event === "text");
      assert.ok(t1TextFrames.length >= 8, `Turn 1 must stream >= 8 text chunks, got ${t1TextFrames.length}`);
      assert.ok(t1Frames.some((f) => f.event === "thinking"), "Turn 1 must emit thinking deltas");
      assert.ok(t1Frames.some((f) => f.event === "tool_use" && f.data.tool?.name === "Write"), "Turn 1 must emit Write tool_use");
      assert.ok(t1Frames.some((f) => f.event === "tool_result"), "Turn 1 must emit tool_result");
      const t1Done = t1Frames.find((f) => f.event === "done");
      assert.ok(t1Done, "Turn 1 must complete with done event");
      assert.equal(t1Done.data.message.content, expectedT1);
      assert.equal(t1Done.data.message.status, "done");
      assert.equal(t1Done.data.session.claude_session_id, "claude-sess-two-turn-777");

      // -------- Turn 2: --resume claude_session_id; abort POST /chat right after chunk 3; reconnect via /stream --------
      const expectedT2 = Array.from({ length: 10 }, (_, i) => `[T2-CHUNK-${i + 1}] `).join("");
      const ac = new AbortController();
      const turn2Res = await fetch(`${h.base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: H_WS,
        body: JSON.stringify({ sessionId: session.id, message: "TWO_TURN_LONG_TURN2: continue analysis" }),
        signal: ac.signal,
      });
      assert.equal(turn2Res.status, 200);
      const reader = turn2Res.body.getReader();
      const dec = new TextDecoder();
      let preDisconnect = "";
      while (!preDisconnect.includes("[T2-CHUNK-3]")) {
        const { value, done } = await reader.read();
        if (done) break;
        preDisconnect += dec.decode(value, { stream: true });
      }
      assert.match(preDisconnect, /\[T2-CHUNK-1\]/);
      assert.match(preDisconnect, /\[T2-CHUNK-2\]/);
      assert.match(preDisconnect, /\[T2-CHUNK-3\]/);

      // Simulate browser F5 refresh mid-stream
      ac.abort();
      await reader.cancel().catch(() => {});

      // Immediately reconnect via GET /api/v1/workspace/sessions/:id/stream and chase to done
      const streamRes = await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}/stream`, { headers: H_WS_GET });
      assert.equal(streamRes.status, 200);
      const reFrames = parseSseAll(await streamRes.text());
      const snap = reFrames.find((f) => f.event === "snapshot");
      assert.ok(snap, "reconnected stream must emit snapshot");
      assert.match(snap.data.content, /\[T2-CHUNK-3\]/, "snapshot must contain chunks emitted before disconnect");
      const t2Done = reFrames.find((f) => f.event === "done");
      assert.ok(t2Done, "reconnected stream must reach done");
      assert.equal(t2Done.data.message.content, expectedT2);
      assert.equal(t2Done.data.message.status, "done");

      // Verify child process received --resume claude-sess-two-turn-777 on Turn 2
      const calls = h.readCalls();
      assert.equal(calls.length, 2);
      const resumeIdx = calls[1].args.indexOf("--resume");
      assert.ok(resumeIdx >= 0, "Turn 2 child process must receive --resume");
      assert.equal(calls[1].args[resumeIdx + 1], "claude-sess-two-turn-777");

      // Verify GET /api/v1/workspace/sessions/:id persisted all 4 messages 100% intact with status="done"
      const detail = await (await fetch(`${h.base}/api/v1/workspace/sessions/${session.id}`, { headers: H_WS_GET })).json();
      assert.equal(detail.ok, true);
      assert.equal(detail.session.turn_count, 2);
      assert.equal(detail.session.claude_session_id, "claude-sess-two-turn-777");
      assert.equal(detail.messages.length, 4, "must persist exactly 4 messages (user1, assistant1, user2, assistant2)");
      assert.equal(detail.messages[0].role, "user");
      assert.equal(detail.messages[0].content, "TWO_TURN_LONG_TURN1: build artifact");
      assert.equal(detail.messages[0].status, "done");
      assert.equal(detail.messages[1].role, "assistant");
      assert.equal(detail.messages[1].content, expectedT1);
      assert.equal(detail.messages[1].thinking, "Turn1-Think-A: preparing write.");
      assert.equal(detail.messages[1].tool_events.length, 1);
      assert.equal(detail.messages[1].tool_events[0].name, "Write");
      assert.equal(detail.messages[1].status, "done");
      assert.equal(detail.messages[2].role, "user");
      assert.equal(detail.messages[2].content, "TWO_TURN_LONG_TURN2: continue analysis");
      assert.equal(detail.messages[2].status, "done");
      assert.equal(detail.messages[3].role, "assistant");
      assert.equal(detail.messages[3].content, expectedT2);
      assert.equal(detail.messages[3].status, "done");

      // Lock must be released cleanly
      const stDone = await (await fetch(`${h.base}/api/v1/workspace/status`, { headers: H_WS_GET })).json();
      assert.equal(stDone.lockBusy, false);
    } finally {
      await h.closeAll();
    }
  });

  test("P0-1: buildSafeChildEnv & spawned Claude child receive zero management/control env vars", async () => {
    const FORBIDDEN_KEYS = [
      "DASHBOARD_TOKEN",
      "INGEST_TOKEN",
      "INGEST_TOKEN_ROLE",
      "WORKSPACE_TOKEN",
      "SESSION_SECRET",
      "QUOTA_REFRESH_SECRET",
      "AUDIT_HMAC_KEY",
      "DB_PATH",
      "USAGE_HUB_WORKSPACE_ROOT",
      "USAGE_HUB_CLAUDE_BIN",
      "USAGE_HUB_SESSION_LOCK_FILE",
      "USAGE_HUB_EGRESS_LOCK_FILES",
      "ORCA_SESSION_LOCK_FILE",
      "ORCA_SINGLE_CONF",
      "SINGLE_NODE_MODE",
      "FLEET_SUMMARY_DIR",
    ];
    const noisyEnv = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/home/coder",
      USER: "coder",
      TZ: "Asia/Kolkata",
      HTTP_PROXY: "http://127.0.0.1:18080",
      HTTPS_PROXY: "http://127.0.0.1:18080",
      NO_PROXY: "127.0.0.1,localhost",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DASHBOARD_TOKEN: "secret-dash-token-999",
      INGEST_TOKEN: "secret-ingest-token-999",
      INGEST_TOKEN_ROLE: "ingest",
      WORKSPACE_TOKEN: "secret-ws-token-999",
      SESSION_SECRET: "secret-session-999",
      QUOTA_REFRESH_SECRET: "secret-quota-999",
      AUDIT_HMAC_KEY: "secret-audit-999",
      DB_PATH: "/usage-hub-data/usage-hub.db",
      USAGE_HUB_WORKSPACE_ROOT: "/workspace",
      USAGE_HUB_CLAUDE_BIN: "/opt/claude-code/claude",
      USAGE_HUB_SESSION_LOCK_FILE: "/run/fleet-control/session.lock",
      USAGE_HUB_EGRESS_LOCK_FILES: "/run/fleet-control/egress-mismatch.lock",
      ORCA_SESSION_LOCK_FILE: "/run/fleet-control/session.lock",
      ORCA_SINGLE_CONF: "/etc/orca-single/single.conf",
      SINGLE_NODE_MODE: "1",
      FLEET_SUMMARY_DIR: "/srv/summary",
      RANDOM_UNLISTED_SECRET: "must-not-pass",
    };

    // 1. Unit-check buildSafeChildEnv whitelist
    const safeEnv = buildSafeChildEnv(noisyEnv);
    for (const k of Object.keys(safeEnv)) {
      assert.ok(SAFE_CHILD_ENV_KEYS.includes(k), `unexpected non-whitelisted key in child env: ${k}`);
    }
    const leakedInUnit = FORBIDDEN_KEYS.filter((k) => k in safeEnv);
    assert.equal(leakedInUnit.length, 0, `forbidden keys leaked into buildSafeChildEnv: ${leakedInUnit.join(",")}`);
    assert.equal("RANDOM_UNLISTED_SECRET" in safeEnv, false);
    assert.equal(safeEnv.TZ, "Asia/Kolkata");
    assert.equal(safeEnv.HTTP_PROXY, "http://127.0.0.1:18080");
    assert.equal(safeEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");

    // 2. Unit-check scrubStandaloneProcessEnv
    const bootEnv = { ...noisyEnv };
    scrubStandaloneProcessEnv(bootEnv);
    const remainingAfterScrub = FORBIDDEN_KEYS.filter((k) => k in bootEnv);
    assert.equal(remainingAfterScrub.length, 0, `keys survived scrubStandaloneProcessEnv: ${remainingAfterScrub.join(",")}`);
    assert.equal(bootEnv.HTTP_PROXY, "http://127.0.0.1:18080");

    // 3. End-to-end spawn check: inject admin/control vars into process.env and assert child sees 0 of them
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-env-iso-"));
    const dumpPath = path.join(tmpDir, "child-env.json");
    const probeClaude = path.join(tmpDir, "probe-claude");
    fs.writeFileSync(
      probeClaude,
      `#!/usr/bin/env node
const fs = require("node:fs");
process.stdin.resume();
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify(process.env));
  const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  emit({ type: "system", subtype: "init", session_id: "env-iso-sess-1", model: "claude-sonnet-4-5" });
  emit({ type: "result", subtype: "success", result: "ENV_OK", session_id: "env-iso-sess-1", usage: { input_tokens: 1, output_tokens: 1 } });
});
`,
      { mode: 0o755 },
    );

    const saved = {};
    const injected = {
      DASHBOARD_TOKEN: "live-dash-secret-0123456789abcdef",
      INGEST_TOKEN: "live-ingest-secret-0123456789abcdef",
      WORKSPACE_TOKEN: "live-ws-secret-0123456789abcdef",
      SESSION_SECRET: "live-session-secret-0123456789abcdef",
      QUOTA_REFRESH_SECRET: "live-quota-secret-0123456789abcdef",
      AUDIT_HMAC_KEY: "live-audit-secret-0123456789abcdef",
      DB_PATH: "/usage-hub-data/usage-hub.db",
      USAGE_HUB_WORKSPACE_ROOT: "/workspace",
      USAGE_HUB_CLAUDE_BIN: "/opt/claude-code/claude",
      HTTP_PROXY: "http://127.0.0.1:18080",
      TZ: "Asia/Kolkata",
    };
    for (const [k, v] of Object.entries(injected)) {
      saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
      process.env[k] = v;
    }

    const dbPath = path.join(tmpDir, "hub.db");
    const wsRoot = path.join(tmpDir, "ws");
    const lockFile = path.join(tmpDir, "session.lock");
    const app = createUsageHubServer({
      dbPath,
      ingestToken: "ing-env-iso-token-0123456789abcdef",
      dashboardToken: "dash-env-iso-token-0123456789abcdef",
      workspaceToken: "ws-env-iso-token-0123456789abcdef",
      workspaceRoot: wsRoot,
      sessionLockFile: lockFile,
      egressLockFiles: [path.join(tmpDir, "no-egress.lock")],
      claudeBin: probeClaude,
      readWorkers: 0,
    });
    await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    try {
      const H = { Authorization: "Bearer ws-env-iso-token-0123456789abcdef", "Content-Type": "application/json" };
      const sessRes = await fetch(`${base}/api/v1/workspace/sessions`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ title: "env-iso" }),
      });
      assert.equal(sessRes.status, 201);
      const { session } = await sessRes.json();

      const chatRes = await fetch(`${base}/api/v1/workspace/chat`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({ sessionId: session.id, message: "check env" }),
      });
      assert.equal(chatRes.status, 200);
      await chatRes.text();

      const childEnv = JSON.parse(fs.readFileSync(dumpPath, "utf8"));
      const leakedInChild = Object.keys(childEnv).filter(
        (k) => FORBIDDEN_KEYS.includes(k) || k.startsWith("USAGE_HUB_"),
      );
      assert.equal(leakedInChild.length, 0, `spawned claude child leaked control env vars: ${leakedInChild.join(",")}`);
      assert.equal(childEnv.HTTP_PROXY, "http://127.0.0.1:18080");
      assert.equal(childEnv.TZ, "Asia/Kolkata");
    } finally {
      for (const [k, orig] of Object.entries(saved)) {
        if (orig === undefined) delete process.env[k];
        else process.env[k] = orig;
      }
      await app.close(1000);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
