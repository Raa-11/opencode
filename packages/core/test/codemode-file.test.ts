import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import { CodeMode } from "@opencode/codemode"
import { CodeModeDiffs } from "@opencode/core/codemode/diffs"
import { CodeModeExecution } from "@opencode/core/codemode/execution"
import { CodeModeFetch } from "@opencode/core/codemode/fetch"
import { CodeModeFile } from "@opencode/core/codemode/file"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Instructions } from "@opencode/core/instructions/index"
import { Permission } from "@opencode/core/permission"
import { Tool } from "@opencode/core/tool"
import { execute } from "@opencode/core/tool/runtime"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Effect } from "effect"
import { codeModeServices } from "./fixture/codemode"
import { tmpdir } from "./fixture/tmpdir"
import { readInitial } from "./lib/instructions"
import { permissionService } from "./lib/permission"
import { noToolCalls } from "./lib/tool"

const context = {
  sessionID: Session.ID.make("ses_codemode_file"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_codemode_file"),
  id: Tool.CallID.make("call_codemode_file"),
  progress: () => Effect.void,
  tool: noToolCalls,
}

const allowAll = permissionService({ assert: () => Effect.void, assertNotDenied: () => Effect.void })

const create = (services?: Context.Context<CodeModeTool.Services>, permission = allowAll) =>
  CodeModeTool.create({
    inventory: { tools: new Map() },
    mode: { full: services !== undefined, agents: false },
    executeTool: (_, tool, input, ctx) => execute(tool, input, ctx),
    permission,
    services,
  })

const runRaw = (directory: string, code: string, permission = allowAll, services = codeModeServices(directory)) =>
  Effect.runPromise(create(services, permission).execute({ code }, context))

const run = async (directory: string, code: string, permission = allowAll, services = codeModeServices(directory)) => {
  const result = await runRaw(directory, code, permission, services)
  if (result.metadata?.error) throw new Error(result.output.output)
  return JSON.parse(result.output.output)
}

const failure = `const failure = async (fn) => {
  try { await fn(); return null }
  catch (e) { return { name: e.name, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path, message: e.message } }
}`

describe("Code Mode file(path)", () => {
  test("is lazy, exposes the exact API surface, accepts file: URLs, and rejects invalid paths", async () => {
    await using tmp = await tmpdir()
    const asked: Array<Permission.AssertInput> = []
    const record = { assert: (input: Permission.AssertInput) => Effect.sync(() => void asked.push(input)) }
    const ops: Array<string> = []
    const services = codeModeServices(tmp.path, record, undefined, (files) => ({
      stat: (target) => {
        ops.push(`stat:${target}`)
        return files.stat(target)
      },
      read: (target, range) => {
        ops.push(`read:${target}`)
        return files.read(target, range)
      },
    }))
    const url = pathToFileURL(path.join(tmp.path, "from-url.txt")).href
    const raw = await runRaw(
      tmp.path,
      `const f = file("never-touched.txt")
      const s = f.slice(0, 4)
      const fromUrl = file(${JSON.stringify(url)})
      const fromUrlObj = file(new URL(${JSON.stringify(url)}))
      const bad = [undefined, null, 123, {}, "", new URL("https://example.com/a")].map((value) => {
        try { file(value); return null } catch (e) { return e.name }
      })
      return {
        path: f.path,
        slicePath: s.path,
        urlPath: fromUrl.path,
        urlObjPath: fromUrlObj.path,
        keys: Object.keys(f).sort(),
        hasGlob: "glob" in file,
        bad,
      }`,
      permissionService(record),
      services,
    )
    expect(raw.metadata?.error).toBeUndefined()
    expect(JSON.parse(raw.output.output)).toEqual({
      path: "never-touched.txt",
      slicePath: "never-touched.txt",
      urlPath: path.join(tmp.path, "from-url.txt"),
      urlObjPath: path.join(tmp.path, "from-url.txt"),
      keys: ["append", "bytes", "delete", "exists", "json", "path", "slice", "stat", "text", "write"],
      hasGlob: false,
      bad: ["TypeError", "TypeError", "TypeError", "TypeError", "TypeError", "TypeError"],
    })
    expect(asked).toEqual([])
    expect(ops).toEqual([])
    expect(raw.output.toolCalls).toEqual([])
  })

  test("write, append, and delete do not require read permission", async () => {
    await using tmp = await tmpdir()
    const actions: Array<string> = []
    const denyRead = {
      assert: (input: Permission.AssertInput) => {
        actions.push(input.action)
        if (input.action === "read")
          return Effect.fail(new Permission.BlockedError({ rules: [], permission: input.action, resources: input.resources }))
        return Effect.void
      },
    }
    const services = codeModeServices(tmp.path, denyRead)
    const result = await run(
      tmp.path,
      `const w = await file("out.txt").write("one\\n")
      const a = await file("out.txt").append("two\\n")
      await file("out.txt").delete()
      return { w, a }`,
      permissionService(denyRead),
      services,
    )
    expect(result).toEqual({ w: 4, a: 4 })
    expect(actions).toEqual(["edit", "edit", "edit"])
  })

  test("reads text (stripping BOM), json (with SyntaxError), and plain Uint8Array bytes", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "bom.txt"), "\uFEFFhello")
    await Bun.write(path.join(tmp.path, "ok.json"), '{"n":42}')
    await Bun.write(path.join(tmp.path, "bad.json"), "{nope")
    await Bun.write(path.join(tmp.path, "raw.bin"), new Uint8Array([0, 1, 255]))
    await fs.mkdir(path.join(tmp.path, "dir"))

    const result = await run(
      tmp.path,
      `${failure}
      const b = await file("raw.bin").bytes()
      return {
        text: await file("bom.txt").text(),
        json: await file("ok.json").json(),
        badJson: (await failure(() => file("bad.json").json())).name,
        isUint8: b instanceof Uint8Array,
        ctor: b.constructor.name,
        isBuffer: typeof Buffer !== "undefined" ? Buffer.isBuffer(b) : false,
        bytes: [...b],
        missing: await failure(() => file("nope.txt").text()),
        dir: await failure(() => file("dir").text()),
      }`,
    )
    expect(result.text).toBe("hello")
    expect(result.json).toEqual({ n: 42 })
    expect(result.badJson).toBe("SyntaxError")
    expect(result.isUint8).toBe(true)
    expect(result.ctor).toBe("Uint8Array")
    expect(result.isBuffer).toBe(false)
    expect(result.bytes).toEqual([0, 1, 255])
    expect(result.missing).toMatchObject({ code: "ENOENT", syscall: "open", path: "nope.txt" })
    expect(typeof result.missing.errno).toBe("number")
    expect(result.dir).toMatchObject({ code: "EISDIR", syscall: "open", path: "dir" })
  })

  test("exists and stat handle files, directories, and missing paths as plain JSON", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "a.txt"), "hello")
    await fs.mkdir(path.join(tmp.path, "sub"))

    const result = await run(
      tmp.path,
      `const fs = await file("a.txt").stat()
      const ds = await file("sub").stat()
      const ms = await file("missing.txt").stat()
      return {
        exists: [await file("a.txt").exists(), await file("sub").exists(), await file("missing.txt").exists()],
        fileKeys: Object.keys(fs).sort(),
        fs,
        ds,
        ms,
      }`,
    )
    expect(result.exists).toEqual([true, false, false])
    expect(result.fileKeys).toEqual(["mtimeMs", "size", "type"])
    expect(result.fs).toMatchObject({ type: "file", size: 5 })
    expect(typeof result.fs.mtimeMs).toBe("number")
    expect(result.ds.type).toBe("directory")
    expect(result.ms).toBeNull()
  })

  // Windows requires elevated privileges or Developer Mode to create symlinks.
  test.skipIf(process.platform === "win32")("exists and stat follow valid symlinks and report dangling ones", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "target.txt"), "abcdef")
    await fs.mkdir(path.join(tmp.path, "folder"))
    await fs.symlink(path.join(tmp.path, "target.txt"), path.join(tmp.path, "link.txt"))
    await fs.symlink(path.join(tmp.path, "folder"), path.join(tmp.path, "link-dir"))
    await fs.symlink(path.join(tmp.path, "gone.txt"), path.join(tmp.path, "dangling.txt"))

    const result = await run(
      tmp.path,
      `return {
        exists: [
          await file("link.txt").exists(),
          await file("link-dir").exists(),
          await file("dangling.txt").exists(),
        ],
        link: await file("link.txt").stat(),
        linkDir: await file("link-dir").stat(),
        dangling: await file("dangling.txt").stat(),
      }`,
    )
    expect(result.exists).toEqual([true, false, false])
    expect(result.link).toMatchObject({ type: "file", size: 6 })
    expect(result.linkDir.type).toBe("directory")
    expect(result.dangling.type).toBe("symlink")
  })

  test("slice is lazy, clamps at read time, composes when nested, and rejects mutations", async () => {
    await using tmp = await tmpdir()
    const result = await run(
      tmp.path,
      `${failure}
      const f = file("grow.txt")
      const wide = f.slice(0, 100)
      const tail = f.slice(-4)
      await f.write("01234")
      const first = [await wide.text(), await tail.text()]
      await f.write("0123456789")
      const second = [
        await wide.text(),
        await tail.text(),
        await f.slice(2, 8).slice(-3, -1).text(),
        await f.slice(-4).slice(1, 3).text(),
        await f.slice(5, 2).text(),
        await f.slice(2, 5).exists(),
        (await f.slice(2, 5).stat()).size,
      ]
      const bad = [
        (await failure(() => f.slice(0, 2).write("x"))).name,
        (await failure(() => f.slice(0, 2).append("x"))).name,
        (await failure(() => f.slice(0, 2).delete())).name,
        (await failure(() => f.slice().write("x"))).name,
        (await failure(() => file("missing.txt").slice(5, 2).text())).code,
      ]
      return { first, second, bad, intact: await f.text() }`,
    )
    expect(result.first).toEqual(["01234", "1234"])
    expect(result.second).toEqual(["0123456789", "6789", "56", "78", "", true, 10])
    expect(result.bad).toEqual(["TypeError", "TypeError", "TypeError", "TypeError", "ENOENT"])
    expect(result.intact).toBe("0123456789")
  })

  test("write and append support all sources, stream FileRef copies, handle self-copy, and skip big diffs", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "dir"))
    await Bun.write(path.join(tmp.path, "src.txt"), "0123456789")
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("from-http"),
    })
    try {
      const reads: Array<string> = []
      const streamed: Array<string> = []
      const services = codeModeServices(tmp.path, undefined, undefined, (files) => ({
        read: (target, range) => {
          reads.push(path.relative(tmp.path, target))
          return files.read(target, range)
        },
        stream: (target, options) => {
          streamed.push(path.relative(tmp.path, target))
          return files.stream!(target, options)
        },
      }))
      const big = "x".repeat(CodeModeDiffs.MAX_PATCH_BYTES + 10)
      await Bun.write(path.join(tmp.path, "big.txt"), "old")
      const raw = await runRaw(
        tmp.path,
        `${failure}
        const nStr = await file("nested/a/str.txt").write("hello")
        const nU8 = await file("u8.bin").write(new Uint8Array([1, 2, 3]))
        const ab = new Uint8Array([4, 5]).buffer
        const nAb = await file("ab.bin").write(ab)
        const nCopy = await file("deep/copy.txt").write(file("src.txt"))
        const nSlice = await file("slice.txt").write(file("src.txt").slice(2, 6))
        const nSelf = await file("src.txt").write(file("src.txt"))
        const nSelfSlice = await file("src.txt").write(file("src.txt").slice(1, 5))
        const nSelfAppend = await file("src.txt").append(file("src.txt"))
        const nResp = await file("resp.txt").write(await fetch(${JSON.stringify(server.url.href)}))
        const nBig = await file("big.txt").write(${JSON.stringify(big)})
        const nAppNew = await file("logs/sub/out.log").append("line1\\n")
        const nAppFile = await file("logs/sub/out.log").append(file("slice.txt"))
        const dirWrite = await failure(() => file("dir").write("x"))
        const dirAppend = await failure(() => file("dir").append("x"))
        const badSrc = await failure(() => file("bad.txt").write(123))
        return {
          counts: [nStr, nU8, nAb, nCopy, nSlice, nSelf, nSelfSlice, nSelfAppend, nResp, nBig, nAppNew, nAppFile],
          dirWrite: dirWrite.code,
          dirAppend: dirAppend.code,
          badSrc: badSrc.name,
        }`,
        allowAll,
        services,
      )
      expect(raw.metadata?.error).toBeUndefined()
      const result = JSON.parse(raw.output.output)
      expect(result.counts).toEqual([5, 3, 2, 10, 4, 10, 4, 4, 9, big.length, 6, 4])
      expect(result.dirWrite).toBe("EISDIR")
      expect(result.dirAppend).toBe("EISDIR")
      expect(result.badSrc).toBe("TypeError")
      expect(await Bun.file(path.join(tmp.path, "nested/a/str.txt")).text()).toBe("hello")
      expect([...(await Bun.file(path.join(tmp.path, "u8.bin")).bytes())]).toEqual([1, 2, 3])
      expect([...(await Bun.file(path.join(tmp.path, "ab.bin")).bytes())]).toEqual([4, 5])
      expect(await Bun.file(path.join(tmp.path, "deep/copy.txt")).text()).toBe("0123456789")
      expect(await Bun.file(path.join(tmp.path, "slice.txt")).text()).toBe("2345")
      expect(await Bun.file(path.join(tmp.path, "src.txt")).text()).toBe("12341234")
      expect(await Bun.file(path.join(tmp.path, "resp.txt")).text()).toBe("from-http")
      expect(await Bun.file(path.join(tmp.path, "logs/sub/out.log")).text()).toBe("line1\n2345")
      // FileRef copies streamed instead of calling files.read, and big.txt skipped reading before.
      expect(streamed).toContain("src.txt")
      expect(streamed).toContain("slice.txt")
      expect(reads).not.toContain("big.txt")
      expect(reads).not.toContain("src.txt")
    } finally {
      await server.stop(true)
    }
  })

  test("self-copy of a slice works when backend has no writeStream", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "a.txt"), "0123456789")
    const services = codeModeServices(tmp.path, undefined, undefined, () => ({
      writeStream: undefined,
    }))
    const count = await run(
      tmp.path,
      `return await file("a.txt").write(file("a.txt").slice(3, 7))`,
      allowAll,
      services,
    )
    expect(count).toBe(4)
    expect(await Bun.file(path.join(tmp.path, "a.txt")).text()).toBe("3456")
  })

  test("repeated appends coalesce in CodeModeDiffs without exhausting MAX_FILES", async () => {
    await using tmp = await tmpdir()
    const total = CodeModeDiffs.MAX_FILES + 10
    const raw = await runRaw(
      tmp.path,
      `for (let i = 0; i < ${total}; i++) await file("app.log").append("line\\n")
      await file("after.txt").write("ok\\n")
      return true`,
    )
    expect(raw.metadata?.error).toBeUndefined()
    const files = raw.metadata?.files as Array<{ file: string; status: string; additions?: number; deletions?: number }>
    expect(files).toHaveLength(2)
    expect(files[0]).toEqual({ file: "app.log", status: "added", additions: total, deletions: 0 })
    expect(files[1]).toMatchObject({ file: "after.txt", status: "added", additions: 1 })
  })

  test("delete removes files, rejects directories with EISDIR, and throws ENOENT when missing", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "gone.txt"), "bye")
    await fs.mkdir(path.join(tmp.path, "dir"))
    const raw = await runRaw(
      tmp.path,
      `${failure}
      await file("gone.txt").delete()
      return {
        dir: await failure(() => file("dir").delete()),
        missing: await failure(() => file("missing.txt").delete()),
      }`,
    )
    expect(raw.metadata?.error).toBeUndefined()
    const result = JSON.parse(raw.output.output)
    expect(result.dir).toMatchObject({ code: "EISDIR", syscall: "unlink", path: "dir" })
    expect(result.missing).toMatchObject({ code: "ENOENT", syscall: "unlink", path: "missing.txt" })
    expect(await Bun.file(path.join(tmp.path, "gone.txt")).exists()).toBe(false)
    expect(raw.metadata?.files).toEqual([{ file: "gone.txt", status: "deleted" }])
  })

  test("fetch streams file() and sliced file() bodies across 307 redirects, and still accepts Bun.file()", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "payload.json"), '{"hello":"world"}')
    const seen: Array<{ path: string; method: string; type: string | null; length: string | null; body: string }> = []
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        const body = await req.text()
        seen.push({
          path: url.pathname,
          method: req.method,
          type: req.headers.get("content-type"),
          length: req.headers.get("content-length"),
          body,
        })
        if (url.pathname === "/redir") return new Response(null, { status: 307, headers: { location: "/final" } })
        return new Response("ok")
      },
    })
    try {
      const base = server.url.href.replace(/\/$/, "")
      const result = await run(
        tmp.path,
        `${failure}
        await fetch("${base}/redir", { method: "POST", body: file("payload.json") })
        await fetch("${base}/slice", { method: "POST", body: file("payload.json").slice(2, 7) })
        await fetch("${base}/bun", { method: "POST", body: Bun.file("payload.json") })
        const bad = await failure(() => fetch("${base}/bad", { method: "POST", body: { nope: 1 } }))
        return { bad: bad.message }`,
      )
      expect(seen).toEqual([
        { path: "/redir", method: "POST", type: "application/json;charset=utf-8", length: "17", body: '{"hello":"world"}' },
        { path: "/final", method: "POST", type: "application/json;charset=utf-8", length: "17", body: '{"hello":"world"}' },
        { path: "/slice", method: "POST", type: "application/json;charset=utf-8", length: "5", body: "hello" },
        { path: "/bun", method: "POST", type: "application/json;charset=utf-8", length: "17", body: '{"hello":"world"}' },
      ])
      expect(result.bad).toContain("file()")
    } finally {
      await server.stop(true)
    }
  })

  test("REPL save() and restore() preserve lazy and sliced FileRef handles including write() identity", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "data.txt"), "abcdefghij")
    const extensions = [CodeModeFetch.extension, CodeModeFile.extension]
    const runtime = CodeMode.make({ extensions })
    const services = codeModeServices(tmp.path)
    const provide = <A, E>(effect: Effect.Effect<A, E, CodeModeExecution.Service | Permission.Service>) =>
      effect.pipe(
        Effect.provide(services),
        Effect.provideService(CodeModeExecution.Service, { ...context, signal: new AbortController().signal }),
        Effect.provideService(Permission.Service, allowAll),
      )

    const session = runtime.experimental.session(undefined, { extensions })
    const first = await Effect.runPromise(
      provide(
        session.eval(
          `const whole = file("data.txt")
          const part = whole.slice(2, 8).slice(-3)
          const out = file("out.txt")`,
        ),
      ),
    )
    expect(first.ok).toBe(true)

    const saved = CodeMode.toBytes(await Effect.runPromise(session.save()))
    const restored = await Effect.runPromise(runtime.experimental.restore(saved, { extensions }))
    const second = await Effect.runPromise(
      provide(
        restored.eval(
          `const written = await out.write(part)
          return { whole: await whole.text(), part: await part.text(), written, out: await out.text() }`,
        ),
      ),
    )
    expect(second).toMatchObject({
      ok: true,
      value: { whole: "abcdefghij", part: "fgh", written: 3, out: "fgh" },
    })
  })

  test("non-REPL const file shadowing works and deprecated Bun global remains functional", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "a.txt"), "hi")
    const result = await run(
      tmp.path,
      `const file = "x"
      const text = await Bun.file("a.txt").text()
      return { file, text }`,
    )
    expect(result).toEqual({ file: "x", text: "hi" })
  })

  test("emits TUI rows for I/O methods with final status, and none for file(path) alone", async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "a.txt"), "hello")
    const raw = await runRaw(
      tmp.path,
      `const unused = file("unused.txt")
      await file("a.txt").text()
      try { await file("missing.txt").text() } catch {}
      await file("b.txt").write(file("a.txt"))
      await file("b.txt").append("!")
      await file("b.txt").delete()
      return unused.path`,
    )
    expect(raw.metadata?.error).toBeUndefined()
    expect(raw.output.toolCalls).toEqual([
      { tool: "read", status: "completed", input: { path: "a.txt" } },
      { tool: "read", status: "error", input: { path: "missing.txt" } },
      { tool: "write", status: "completed", input: { path: "b.txt", from: "a.txt" } },
      { tool: "write", status: "completed", input: { path: "b.txt" } },
      { tool: "delete", status: "completed", input: { path: "b.txt" } },
    ])
  })

  test("instructions render the tight signature when enabled and omit it when disabled", async () => {
    const enabled = await Effect.runPromise(
      readInitial(Instructions.combine([CodeModeInstructions.make({ tools: [] }), CodeModeFile.instructions(true)])),
    )
    const expected = [
      "## file(path) in Code Mode",
      "",
      "```ts",
      "file(path: string): FileRef // lazy; supports ~, machine:path, fetch body",
      "// src: string | Uint8Array | FileRef | Response (creates parents; streams FileRef)",
      "type FileRef = {",
      "  path: string",
      "  text(): Promise<string>; json(): Promise<unknown>; bytes(): Promise<Uint8Array>",
      "  slice(startByte?: number, endByte?: number): FileRef // 0-based, negative from EOF",
      '  exists(): Promise<boolean>; stat(): Promise<{ type: "file"|"directory"|"symlink"|"other"; size: number; mtimeMs: number } | null>',
      "  write(src): Promise<number>; append(src): Promise<number>; delete(): Promise<void> // files only",
      "}",
      "```",
    ].join("\n")
    expect(enabled.text).toContain(expected)
    expect(enabled.text).not.toMatch(/Bun\.(file|write|Glob)|file\.glob|ArrayBuffer/)

    const disabled = await Effect.runPromise(readInitial(CodeModeFile.instructions(false)))
    expect(disabled.text).toBe("")
  })
})
