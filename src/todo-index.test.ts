import { test, afterEach } from "node:test"
import assert from "node:assert/strict"
import { makeGraphRequest, makePagedGraphRequest } from "./todo-index.js"

const originalFetch = global.fetch

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

afterEach(() => {
  global.fetch = originalFetch
})

// Regression test for the flaky "empty on first call, correct on immediate
// retry" bug: a single transient Graph API failure (e.g. a 503) used to be
// swallowed into `null` with no retry, and callers had no way to tell that
// apart from a legitimately empty response.
test("makeGraphRequest retries a transient 503 and returns data on the next attempt", async () => {
  let calls = 0
  global.fetch = (async () => {
    calls++
    if (calls === 1) {
      return new Response("Service temporarily unavailable", { status: 503 })
    }
    return jsonResponse({ value: [{ id: "1", title: "Buy milk" }] })
  }) as typeof fetch

  const result = await makeGraphRequest<{ value: { id: string; title: string }[] }>(
    "https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks",
    "fake-token",
  )

  assert.equal(calls, 2, "expected exactly one retry after the transient failure")
  assert.deepEqual(result?.value, [{ id: "1", title: "Buy milk" }])
})

test("makeGraphRequest retries a network-level failure (TypeError from fetch)", async () => {
  let calls = 0
  global.fetch = (async () => {
    calls++
    if (calls === 1) {
      throw new TypeError("fetch failed: socket hang up")
    }
    return jsonResponse({ value: [] })
  }) as typeof fetch

  const result = await makeGraphRequest("https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks", "fake-token")

  assert.equal(calls, 2)
  assert.deepEqual(result, { value: [] })
})

// This is the core regression test: previously, makePagedGraphRequest treated
// a failed page fetch (makeGraphRequest returning null) exactly like "no more
// pages" and returned whatever had accumulated so far — an empty array on a
// first-page failure — masquerading as a successful "no tasks" result. Now a
// persistent failure must be surfaced as an error, not silently swallowed.
test("makePagedGraphRequest throws instead of silently returning an empty list on persistent failure", async () => {
  global.fetch = (async () => new Response("Internal Server Error", { status: 500 })) as typeof fetch

  await assert.rejects(
    () => makePagedGraphRequest("https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks", "fake-token"),
    /Failed to fetch page/,
  )
})

// The scenario reported by the user: get-tasks on a real list returns an
// empty result on the first call, then the exact same call succeeds
// immediately on retry. With automatic retries in makeGraphRequest, a single
// transient failure on the first page no longer needs a manual retry at all.
test("makePagedGraphRequest recovers a transient first-page failure and returns the full task list", async () => {
  let calls = 0
  global.fetch = (async () => {
    calls++
    if (calls === 1) {
      return new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "0" } })
    }
    return jsonResponse({
      value: [
        { id: "1", title: "Buy milk" },
        { id: "2", title: "Walk dog" },
      ],
    })
  }) as typeof fetch

  const tasks = await makePagedGraphRequest<{ id: string; title: string }>(
    "https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks",
    "fake-token",
  )

  assert.equal(calls, 2)
  assert.equal(tasks.length, 2)
  assert.deepEqual(
    tasks.map((t) => t.id),
    ["1", "2"],
  )
})

test("makePagedGraphRequest follows @odata.nextLink across multiple pages", async () => {
  const pages: Record<string, unknown> = {
    "https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks": {
      value: [{ id: "1" }],
      "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks?$skip=1",
    },
    "https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks?$skip=1": {
      value: [{ id: "2" }],
    },
  }

  global.fetch = (async (url: RequestInfo | URL) => {
    const body = pages[url.toString()]
    assert.ok(body, `unexpected URL requested: ${url}`)
    return jsonResponse(body)
  }) as typeof fetch

  const tasks = await makePagedGraphRequest<{ id: string }>(
    "https://graph.microsoft.com/v1.0/me/todo/lists/list-1/tasks",
    "fake-token",
  )

  assert.deepEqual(
    tasks.map((t) => t.id),
    ["1", "2"],
  )
})
