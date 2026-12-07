// Minimal Node.js built-in ambient types for the trusted-worker runtime.
// Orca's generated .orca/types/tsconfig.json omits @types/node by default so plugins stay
// self-contained without requiring node_modules.

declare const process: {
  readonly pid: number
  readonly platform?: string
  readonly env: Record<string, string | undefined>
  cwd(): string
}

type NodeBufferEncoding = 'utf8' | 'base64' | 'base64url' | 'hex'
type NodeBufferLike = Uint8Array & { toString(encoding?: NodeBufferEncoding): string }

interface BufferConstructor {
  from(input: string, encoding?: NodeBufferEncoding): NodeBufferLike
  from(input: Uint8Array | ArrayBuffer | readonly number[]): NodeBufferLike
  concat(list: readonly Uint8Array[]): NodeBufferLike
}

declare const Buffer: BufferConstructor

declare module 'node:crypto' {
  export interface Hash {
    update(data: string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
  export function randomBytes(size: number): Uint8Array & { toString(encoding: 'hex' | 'base64'): string }
  export function randomInt(min: number, max: number): number
  export function randomUUID(): string
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}

declare module 'node:http' {
  export interface IncomingHttpHeaders {
    authorization?: string
    'content-type'?: string
    [key: string]: string | string[] | undefined
  }
  export interface IncomingMessage {
    method?: string
    url?: string
    headers: IncomingHttpHeaders
    on(event: 'data', listener: (chunk: Uint8Array) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    destroy(): void
  }
  export interface ServerResponse {
    statusCode: number
    setHeader(name: string, value: string): void
    end(body?: string): void
  }
  export interface AddressInfo {
    address: string
    family: string
    port: number
  }
  export interface Server {
    listen(port: number, host: string, cb?: () => void): this
    close(cb?: (err?: Error) => void): this
    address(): AddressInfo | string | null
    unref(): this
    on(event: 'error', listener: (err: Error) => void): this
  }
  export function createServer(
    listener: (req: IncomingMessage, res: ServerResponse) => void
  ): Server
}

declare module 'node:fs' {
  export const constants: {
    readonly F_OK: number
    readonly R_OK: number
    readonly W_OK: number
    readonly X_OK: number
  }
  export interface Stats {
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
    readonly mode: number
    readonly size: number
    readonly mtimeMs: number
  }
  export function accessSync(path: string, mode?: number): void
  export function statSync(path: string): Stats
  export function existsSync(path: string): boolean
}

declare module 'node:fs/promises' {
  export interface Stats {
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
    readonly mode: number
    readonly size: number
    readonly mtimeMs: number
  }
  export interface FileHandle {
    write(
      buffer: Uint8Array,
      offset?: number,
      length?: number,
      position?: number | null
    ): Promise<{ bytesWritten: number; buffer: Uint8Array }>
    chmod(mode: number): Promise<void>
    close(): Promise<void>
  }
  export function open(path: string, flags: string | number, mode?: number): Promise<FileHandle>
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { encoding?: 'utf8'; mode?: number }
  ): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
  export function link(existingPath: string, newPath: string): Promise<void>
  export function rename(oldPath: string, newPath: string): Promise<void>
  export function unlink(path: string): Promise<void>
  export function rmdir(path: string): Promise<void>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<NodeBufferLike>
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string): Promise<Stats>
  export function lstat(path: string): Promise<Stats>
  export function realpath(path: string): Promise<string>
  export function utimes(path: string, atime: number | Date, mtime: number | Date): Promise<void>
  export function access(path: string): Promise<void>
  export function symlink(target: string, path: string): Promise<void>
}

declare module 'node:zlib' {
  export function gzipSync(input: Uint8Array | string): NodeBufferLike
  export function gunzipSync(input: Uint8Array): NodeBufferLike
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export const sep: string
  export function basename(p: string, suffix?: string): string
  export function dirname(p: string): string
  export function extname(p: string): string
  export function isAbsolute(p: string): boolean
  export function join(...paths: string[]): string
  export function relative(from: string, to: string): string
  export function resolve(...paths: string[]): string
}

declare module 'node:child_process' {
  export interface ChildProcessWithoutNullStreams {
    stdin: {
      write(chunk: string): boolean
      end(chunk?: string): void
      on(event: 'error', listener: (err: Error) => void): void
    }
    stdout: {
      setEncoding(enc: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    stderr: {
      setEncoding(enc: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    on(event: 'exit' | 'close', listener: (code: number | null, signal: string | null) => void): void
    on(event: 'error', listener: (err: Error) => void): void
    kill(signal?: string): boolean
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: { env?: Record<string, string | undefined>; cwd?: string; stdio?: ['pipe', 'pipe', 'pipe'] }
  ): ChildProcessWithoutNullStreams
}
