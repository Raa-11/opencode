export * as CodeModeFile from "./file.js"

import { Extension, Host } from "@opencode/codemode"
import { FSUtil } from "@opencode/util/fs-util"
import { isUtf8 } from "buffer"
import { Context, Effect, Option, Schema, Stream } from "effect"
import { constants } from "os"
import path from "path"
import { fileURLToPath } from "url"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { Instructions } from "../instructions/index.js"
import { fileDiff } from "../tool/plugin/file-diff.js"
import { CodeModeDiffs } from "./diffs.js"
import { CodeModeExecution, later } from "./execution.js"

/** The session's file services, which the `file` global reads and writes through. */
export type Services = FileAccess.Service | FileWrite.Service | FileMutation.Service

type FileHost = {
  readonly context: FileAccess.Invocation
  readonly access: FileAccess.Interface
  readonly fileWrite: FileWrite.Interface
  readonly fileMutation: FileMutation.Interface
}

type Slice = {
  readonly start?: number
  readonly end?: number
}

type Handle = {
  readonly name: string
  readonly slices: ReadonlyArray<Slice>
}

export type StreamBody = {
  readonly type: string
  readonly size: number | undefined
  readonly open: () => Effect.Effect<ReadableStream<Uint8Array>>
}

// A handle crosses into the VM as a copy and comes back as another, while plain host functions return as themselves.
// Keep `bytes` as a plain function (not `Host.fn`) because psychoscript 0.21.0 only registers plain functions in its
// reverse map for `takesFunctions` and snapshot rewrap.
const handles = new WeakMap<Function, Handle>()

const service = <I, S>(key: Context.Key<I, S>) =>
  Effect.flatMap(Effect.serviceOption(key), (found) =>
    Option.isSome(found)
      ? Effect.succeed(found.value)
      : Effect.die(new Error("Code Mode file() needs the session's file services.")),
  )

// One file operation acting for the execute call. Permission errors pass through as core reports them; filesystem
// errors carry Node's `code`, `errno`, `syscall`, and `path`.
const call = <A, E>(syscall: string, name: string, run: (host: FileHost) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const context = yield* CodeModeExecution.Service
    const access = yield* service(FileAccess.Service)
    const fileWrite = yield* service(FileWrite.Service)
    const fileMutation = yield* service(FileMutation.Service)
    return yield* run({ context, access, fileWrite, fileMutation })
  }).pipe(Effect.mapError((error) => nodeError(error, syscall, name)))

const open = (input: unknown) => {
  if (typeof input === "string") {
    if (input.length === 0) throw new TypeError("file(path) expects a non-empty path string or file: URL.")
    return makeRef({ name: toPath(input), slices: [] })
  }
  if (input instanceof URL) return makeRef({ name: toPath(input), slices: [] })
  throw new TypeError("file(path) expects a non-empty path string or file: URL.")
}

const makeRef = (handle: Handle) => {
  const readRow = { tool: "read", input: { path: handle.name } }
  const bytes = later(() => CodeModeExecution.track(readRow, read(handle)))
  handles.set(bytes, handle)
  return {
    path: handle.name,
    text: later(() => CodeModeExecution.track(readRow, read(handle).pipe(Effect.map(decode)))),
    json: later(() =>
      CodeModeExecution.track(
        readRow,
        read(handle).pipe(
          Effect.flatMap((data) =>
            Effect.try({ try: (): unknown => JSON.parse(decode(data)), catch: (error) => error }),
          ),
        ),
      ),
    ),
    bytes,
    slice: (startByte?: unknown, endByte?: unknown): unknown => {
      const start = normalizeBound(startByte, false)
      const end = normalizeBound(endByte, true)
      const next: Slice = {
        ...(start === undefined ? {} : { start }),
        ...(end === undefined ? {} : { end }),
      }
      return makeRef({ name: handle.name, slices: [...handle.slices, next] })
    },
    exists: later(() => exists(handle)),
    stat: later(() => stat(handle)),
    write: later((src: unknown) => mutate(handle, src, false)),
    append: later((src: unknown) => mutate(handle, src, true)),
    delete: later(() => remove(handle)),
  }
}

const normalizeBound = (value: unknown, isEnd: boolean): number | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== "number") throw new TypeError("file.slice expects numeric byte offsets.")
  if (Number.isNaN(value) || value === -Infinity) return 0
  if (value === Infinity) return isEnd ? undefined : Number.MAX_SAFE_INTEGER
  return Math.trunc(value)
}

const resolveRange = (slices: ReadonlyArray<Slice>, size: number) =>
  slices.reduce(
    (range, slice) => {
      const start = clamp(slice.start, 0, range.length)
      const end = clamp(slice.end, range.length, range.length)
      return { offset: range.offset + start, length: Math.max(end - start, 0) }
    },
    { offset: 0, length: size },
  )

const clamp = (value: number | undefined, fallback: number, size: number) => {
  if (value === undefined) return fallback
  return value < 0 ? Math.max(size + value, 0) : Math.min(value, size)
}

const read = (handle: Handle) =>
  call("open", handle.name, (host) =>
    Effect.gen(function* () {
      const target = yield* host.access.authorizeRead(handle.name, host.context)
      const files = target.environment.files
      if (handle.slices.length === 0) return plainBytes((yield* files.read(target.absolute)).bytes)
      const info = yield* followed(files, target.absolute)
      if (info.type === "directory") return yield* new Environment.WrongKind({ path: target.absolute, actual: info.type })
      const range = resolveRange(handle.slices, info.size)
      if (range.length === 0) return new Uint8Array(0)
      return plainBytes((yield* files.read(target.absolute, range)).bytes)
    }),
  )

// A plain Uint8Array over the same memory: a driver may return a Buffer.
const plainBytes = (bytes: Uint8Array) => new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)

// Only a file exists: directories, dangling symlinks, and missing paths return false.
const exists = (handle: Handle) =>
  call("access", handle.name, (host) =>
    Effect.gen(function* () {
      const target = yield* host.access.authorizeRead(handle.name, host.context)
      return yield* Environment.typeFollowing(target.environment.files, target.absolute).pipe(
        Effect.map((type) => type === "file"),
        Effect.catchTag("Environment.NotFound", () => Effect.succeed(false)),
      )
    }),
  )

// Plain JSON so the result survives REPL snapshots. Follows valid symlinks and reports dangling ones as "symlink".
const stat = (handle: Handle) =>
  call("stat", handle.name, (host) =>
    Effect.gen(function* () {
      const target = yield* host.access.authorizeRead(handle.name, host.context)
      const files = target.environment.files
      const own = yield* statOption(files, target.absolute)
      if (own === undefined) return null
      const info =
        own.type !== "symlink"
          ? own
          : yield* files.read(target.absolute, { offset: 0, length: 0 }).pipe(
              Effect.map((result) => result.info),
              Effect.catchTag("Environment.WrongKind", (error) => Effect.succeed({ ...own, type: error.actual })),
              Effect.catchTag("Environment.NotFound", () => Effect.succeed(own)),
            )
      return { type: fileType(info.type), size: info.size, mtimeMs: info.mtimeMs }
    }),
  )

const fileType = (type: Environment.FileType): "file" | "directory" | "symlink" | "other" =>
  type === "file" || type === "directory" || type === "symlink" ? type : "other"

const mutate = (to: Handle, src: unknown, append: boolean) => {
  if (to.slices.length > 0)
    return Effect.fail(new TypeError(`Cannot ${append ? "append" : "write"} to a sliced file handle.`))
  const from = handleOf(src)
  const row: CodeModeExecution.Row = { tool: "write", input: from ? { path: to.name, from: from.name } : { path: to.name } }
  const action = from
    ? copy(to, from, append)
    : contents(src, append ? "file.append" : "file.write").pipe(Effect.flatMap((bytes) => put(to, bytes, append)))
  return CodeModeExecution.track(row, action)
}

const copy = (to: Handle, from: Handle, append: boolean) =>
  call("open", to.name, (host) =>
    Effect.gen(function* () {
      const source = yield* host.access
        .authorizeRead(from.name, host.context)
        .pipe(Effect.mapError((error) => nodeError(error, "open", from.name)))
      const target = yield* host.fileWrite.target(to.name, host.context)
      return yield* Effect.gen(function* () {
        const sourceInfo = yield* followed(source.environment.files, source.absolute).pipe(
          Effect.flatMap((info) =>
            info.type === "directory"
              ? Effect.fail(new Environment.WrongKind({ path: source.absolute, actual: info.type }))
              : Effect.succeed(info),
          ),
          Effect.mapError((error) => nodeError(error, "open", from.name)),
        )
        const range = from.slices.length > 0 ? resolveRange(from.slices, sourceInfo.size) : undefined
        const existing = yield* statOption(target.environment.files, target.absolute)
        if (existing?.type === "directory")
          return yield* new Environment.WrongKind({ path: target.absolute, actual: existing.type })
        const status = existing === undefined ? "added" : "modified"
        yield* host.fileWrite.authorize(target, host.context)
        const same = isSameFile(source, target)
        const streamFrom = (options?: { readonly offset: number; readonly bytesToRead: number }) =>
          Environment.stream(source.environment.files, source.absolute, options).pipe(
            Stream.mapError((error) => nodeError(error, "open", from.name)),
          )
        if (!append) {
          if (same && range === undefined) return sourceInfo.size
          // Without an atomic writeStream backend, writing a slice of a file onto itself must buffer before truncating.
          if (same && !target.environment.files.writeStream && range !== undefined) {
            const bytes =
              range.length === 0
                ? new Uint8Array(0)
                : (yield* source.environment.files
                    .read(source.absolute, range)
                    .pipe(Effect.mapError((error) => nodeError(error, "open", from.name)))).bytes
            yield* host.fileMutation.write({ target, content: bytes })
            yield* CodeModeDiffs.written(target, status, undefined)
            return bytes.byteLength
          }
          const result = yield* host.fileMutation.writeStream({
            target,
            content: streamFrom(range ? { offset: range.offset, bytesToRead: range.length } : undefined),
          })
          yield* CodeModeDiffs.written(target, status, undefined)
          return result.bytesWritten
        }
        if (existing === undefined)
          yield* target.environment.files.mkdir(target.environment.path.dirname(target.absolute))
        // Bound self-appends to the starting size so streaming does not chase the bytes it just wrote.
        const options = range
          ? { offset: range.offset, bytesToRead: range.length }
          : same
            ? { offset: 0, bytesToRead: sourceInfo.size }
            : undefined
        let bytesWritten = 0
        let wrote = false
        yield* Stream.runForEach(streamFrom(options), (chunk) => {
          if (chunk.byteLength === 0) return Effect.void
          wrote = true
          bytesWritten += chunk.byteLength
          return host.fileMutation.append({ target, content: chunk })
        })
        if (!wrote && existing === undefined)
          yield* host.fileMutation.append({ target, content: new Uint8Array(0) })
        yield* CodeModeDiffs.appended(target, status, undefined)
        return bytesWritten
      }).pipe(host.fileMutation.withLock([target]))
    }),
  )

const put = (to: Handle, bytes: Uint8Array, append: boolean) =>
  call("open", to.name, (host) =>
    Effect.gen(function* () {
      const target = yield* host.fileWrite.target(to.name, host.context)
      return yield* Effect.gen(function* () {
        const existing = yield* statOption(target.environment.files, target.absolute)
        if (existing?.type === "directory")
          return yield* new Environment.WrongKind({ path: target.absolute, actual: existing.type })
        const status = existing === undefined ? "added" : "modified"
        const withinBudget =
          bytes.byteLength <= CodeModeDiffs.MAX_PATCH_BYTES &&
          (append || (existing?.size ?? 0) <= CodeModeDiffs.MAX_PATCH_BYTES)
        const after = withinBudget ? utf8(bytes) : undefined
        const before =
          after === undefined || append || existing === undefined
            ? ""
            : utf8((yield* target.environment.files.read(target.absolute)).bytes)
        const preview =
          after !== undefined && before !== undefined ? fileDiff(target.resource, before, after, status) : undefined
        yield* host.fileWrite.authorize(target, host.context, preview)
        if (append) {
          if (existing === undefined)
            yield* target.environment.files.mkdir(target.environment.path.dirname(target.absolute))
          yield* host.fileMutation.append({ target, content: bytes })
          yield* CodeModeDiffs.appended(target, status, after)
          return bytes.byteLength
        }
        yield* host.fileMutation.write({ target, content: bytes })
        yield* CodeModeDiffs.written(target, status, preview)
        return bytes.byteLength
      }).pipe(host.fileMutation.withLock([target]))
    }),
  )

const remove = (handle: Handle) => {
  if (handle.slices.length > 0) return Effect.fail(new TypeError("Cannot delete a sliced file handle."))
  return CodeModeExecution.track(
    { tool: "delete", input: { path: handle.name } },
    call("unlink", handle.name, (host) =>
      Effect.gen(function* () {
        const target = yield* host.fileWrite.target(handle.name, host.context)
        yield* Effect.gen(function* () {
          const info = yield* target.environment.files.stat(target.absolute)
          if (info.type === "directory")
            return yield* new Environment.WrongKind({ path: target.absolute, actual: info.type })
          yield* host.fileWrite.authorize(target, host.context)
          yield* target.environment.files.remove(target.absolute)
          yield* CodeModeDiffs.record({ file: target.resource, status: "deleted" })
        }).pipe(host.fileMutation.withLock([target]))
      }),
    ),
  )
}

const isSameFile = (left: FileAccess.Target, right: FileAccess.Target) =>
  left.environment.id === right.environment.id &&
  (left.environment.local
    ? FSUtil.resolve(left.absolute) === FSUtil.resolve(right.absolute)
    : left.absolute === right.absolute)

const statOption = (files: Environment.Files, absolute: string) =>
  files.stat(absolute).pipe(Effect.catchTag("Environment.NotFound", () => Effect.undefined))

/** A `file()` handle given as a `fetch` body, read into a Blob of its MIME type. Any other value is left as it is. */
export const body = <A>(value: A) => {
  const from = handleOf(value)
  if (!from) return Effect.succeed(value)
  return Effect.map(read(from), (bytes) => new Blob([owned(bytes)], { type: mime(from.name) }))
}

/**
 * A `file()` handle prepared as a repeatable streaming `fetch` body for HTTP requests, so 307/308 redirects can open a
 * fresh stream. Returns `undefined` for any other value without touching file services.
 */
export const streamBody = (value: unknown) => {
  const from = handleOf(value)
  if (!from) return Effect.undefined
  return call("open", from.name, (host) =>
    Effect.gen(function* () {
      const target = yield* host.access.authorizeRead(from.name, host.context)
      const files = target.environment.files
      const info = yield* followed(files, target.absolute)
      if (info.type === "directory")
        return yield* new Environment.WrongKind({ path: target.absolute, actual: info.type })
      const range = from.slices.length > 0 ? resolveRange(from.slices, info.size) : undefined
      // Skip Content-Length for 0-byte unsliced files because pseudo-files such as /proc/* report size 0.
      const size = range !== undefined ? range.length : info.size > 0 ? info.size : undefined
      const options = range ? { offset: range.offset, bytesToRead: range.length } : undefined
      const prepared: StreamBody = {
        type: mime(from.name),
        size,
        open: () => Stream.toReadableStreamEffect(Environment.stream(files, target.absolute, options)),
      }
      return prepared
    }),
  )
}

const handleOf = (value: unknown) => {
  const bytes = method(value, "bytes")
  return bytes && handles.get(bytes)
}

// Only a host function crosses back from a program, so `bytes`, `arrayBuffer`, or `text` here comes from a host value
// such as a `fetch` response. psychoscript 0.21.0 strips `body.getReader`, so responses are buffered here for now.
const contents = (data: unknown, api: string) => {
  const given = toBytes(data)
  if (given) return Effect.succeed(given)
  const reader = method(data, "bytes") ?? method(data, "arrayBuffer") ?? method(data, "text")
  if (!reader) return Effect.fail(unwritable(api))
  return Effect.tryPromise({ try: async (): Promise<unknown> => reader(), catch: (error) => error }).pipe(
    Effect.flatMap((result) => {
      const bytes = toBytes(result)
      return bytes ? Effect.succeed(bytes) : Effect.fail(unwritable(api))
    }),
  )
}

const unwritable = (api: string) =>
  new TypeError(`${api} expects a string, a Uint8Array, an ArrayBuffer, a file() handle, or a Response.`)

const toBytes = (value: unknown) => {
  if (typeof value === "string") return Buffer.from(value)
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
}

// What a path leads to, through a symlink: reading zero bytes resolves one. A directory behind a link keeps the
// link's own size.
export const followed = (files: Environment.Files, absolute: string) =>
  Effect.flatMap(files.stat(absolute), (own) =>
    own.type !== "symlink"
      ? Effect.succeed(own)
      : files.read(absolute, { offset: 0, length: 0 }).pipe(
          Effect.map((result) => result.info),
          Effect.catchTag("Environment.WrongKind", (error) => Effect.succeed({ ...own, type: error.actual })),
        ),
  )

/** Bytes as text when they are valid UTF-8. */
export const utf8 = (bytes: Uint8Array) =>
  isUtf8(bytes) ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString() : undefined

/** A Blob part cannot be backed by a SharedArrayBuffer, which a workspace provider's driver may return. */
export const owned = (bytes: Uint8Array) =>
  bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes)

/** Reads an own function property from a plain copy returned by a Code Mode program. */
export const method = (value: unknown, key: string) => {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    return undefined
  const found: unknown = Object.entries(value).find(([name]) => name === key)?.[1]
  return typeof found === "function" ? found : undefined
}

/** UTF-8 without a leading byte order mark. */
export const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** Converts a `file:` URL (or `file:` string) to a filesystem path; leaves other strings as passed. */
export const toPath = (input: string | URL) =>
  typeof input === "string" && !input.startsWith("file:") ? input : fileURLToPath(input)

const messages = {
  ENOENT: "no such file or directory",
  EISDIR: "illegal operation on a directory",
  ENOTDIR: "not a directory",
}

/** Maps Environment errors to Node-shaped errors with `code`, `errno`, `syscall`, and `path`. */
export const nodeError = (error: unknown, syscall: string, file: string) => {
  const code = codeOf(error)
  if (code)
    return Object.assign(new Error(`${code}: ${messages[code]}, ${syscall} '${file}'`), {
      code,
      errno: -constants.errno[code],
      syscall,
      path: file,
    })
  if (error instanceof Environment.Failed && error.cause instanceof Error) return error.cause
  return error
}

const codeOf = (error: unknown) => {
  if (error instanceof Environment.NotFound) return "ENOENT"
  if (error instanceof Environment.WrongKind) return error.actual === "directory" ? "EISDIR" : "ENOTDIR"
}

// MIME types for common extensions, with the charset added to common text types.
const types = Object.fromEntries(
  Object.entries({
    "text/plain;charset=utf-8": ["txt", "log", "ini"],
    "text/javascript;charset=utf-8": ["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"],
    "application/json;charset=utf-8": ["json", "map"],
    "text/html;charset=utf-8": ["html", "htm"],
    "text/css;charset=utf-8": ["css"],
    "text/markdown": ["md"],
    "text/csv": ["csv"],
    "text/yaml": ["yaml", "yml"],
    "application/toml": ["toml"],
    "application/xml": ["xml"],
    "application/pdf": ["pdf"],
    "application/zip": ["zip"],
    "application/gzip": ["gz"],
    "application/x-tar": ["tar"],
    "application/wasm": ["wasm"],
    "image/svg+xml": ["svg"],
    "image/png": ["png"],
    "image/jpeg": ["jpg", "jpeg"],
    "image/gif": ["gif"],
    "image/webp": ["webp"],
    "image/avif": ["avif"],
    "image/x-icon": ["ico"],
    "audio/mpeg": ["mp3"],
    "audio/x-wav": ["wav"],
    "video/mp4": ["mp4"],
    "video/webm": ["webm"],
    "font/woff": ["woff"],
    "font/woff2": ["woff2"],
    "font/ttf": ["ttf"],
    "font/otf": ["otf"],
  }).flatMap(([type, extensions]) => extensions.map((ext) => [ext, type])),
)

/** MIME type guessed from a file path's extension. */
export const mime = (name: string) => types[path.extname(name).slice(1).toLowerCase()] ?? "application/octet-stream"

const SliceSchema = Schema.Struct({
  start: Schema.optionalKey(Schema.Number),
  end: Schema.optionalKey(Schema.Number),
})

const SavedHandle = Schema.Struct({
  path: Schema.String,
  slices: Schema.optionalKey(Schema.Array(SliceSchema)),
})

const decodeSaved = Schema.decodeUnknownSync(SavedHandle)

const guide = [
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

const instructionsKey = Instructions.Key.make("core/codemode-file")
const instructionsCodec = Schema.toCodecJson(Schema.String)

/** The short guide to `file(path)`, sent while the session's Code Mode has it. */
export const instructions = (enabled: boolean): Instructions.List =>
  Instructions.make({
    key: instructionsKey,
    codec: instructionsCodec,
    read: Effect.succeed(enabled ? guide : Instructions.removed),
    render: {
      initial: (value) => value,
      changed: (_, current) => current,
      removed: () => "file(path) is no longer available in Code Mode scripts.",
    },
  })

/** Lazy `file(path)` global over the session's files and with the permissions the file tools ask. */
export const extension = Extension.make({
  name: "file",
  globals: {
    file: Host.fn((args) => open(args[0]), {
      snapshot: {
        encode: (value) => {
          const handle = handleOf(value)
          if (!handle) throw new TypeError("Cannot snapshot an unknown file() handle.")
          return handle.slices.length === 0 ? { path: handle.name } : { path: handle.name, slices: handle.slices }
        },
        decode: (data) => {
          const saved = decodeSaved(data)
          return makeRef({ name: saved.path, slices: saved.slices ?? [] })
        },
      },
    }),
  },
})
