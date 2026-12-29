import net from 'node:net';

type Reply = string | number | null | Reply[];

/** A small Redis client: one connection, one command at a time. Enough for running scripts. */
export class RedisClient {
  private buffer: Buffer = Buffer.alloc(0);
  private pending: { resolve: (reply: Reply) => void; reject: (error: Error) => void } | undefined;

  private constructor(private readonly socket: net.Socket) {
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.settle();
    });
    socket.on('error', (error) => this.fail(error));
    socket.on('close', () => this.fail(new Error('Redis closed the connection')));
  }

  static connect(host: string, port: number): Promise<RedisClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, host, () => {
        socket.off('error', reject);
        resolve(new RedisClient(socket));
      });
      socket.once('error', reject);
    });
  }

  command(...args: (string | number)[]): Promise<Reply> {
    if (this.pending) throw new Error('RedisClient runs one command at a time');
    const parts = args.map((a) => String(a)).map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.socket.write(`*${args.length}\r\n${parts.join('')}`);
    });
  }

  close(): void {
    this.pending = undefined;
    this.socket.destroy();
  }

  private fail(error: Error): void {
    this.pending?.reject(error);
    this.pending = undefined;
  }

  private settle(): void {
    if (!this.pending) return;
    const parsed = parseReply(this.buffer, 0);
    if (!parsed) return;
    this.buffer = this.buffer.subarray(parsed.end);
    const { resolve, reject } = this.pending;
    this.pending = undefined;
    if (parsed.value instanceof Error) reject(parsed.value);
    else resolve(parsed.value);
  }
}

/** Parses one RESP2 reply, or returns undefined when more bytes are needed. */
export function parseReply(data: Buffer, start: number): { value: Reply | Error; end: number } | undefined {
  const lineEnd = data.indexOf('\r\n', start);
  if (lineEnd < 0) return undefined;
  const type = String.fromCharCode(data[start]!);
  const line = data.toString('utf8', start + 1, lineEnd);
  let end = lineEnd + 2;
  switch (type) {
    case '+':
      return { value: line, end };
    case '-':
      return { value: new Error(line), end };
    case ':':
      return { value: Number(line), end };
    case '$': {
      const length = Number(line);
      if (length < 0) return { value: null, end };
      if (data.length < end + length + 2) return undefined;
      return { value: data.toString('utf8', end, end + length), end: end + length + 2 };
    }
    case '*': {
      if (Number(line) < 0) return { value: null, end };
      const items: Reply[] = [];
      for (let i = 0; i < Number(line); i++) {
        const item = parseReply(data, end);
        if (!item) return undefined;
        if (item.value instanceof Error) return { value: item.value, end: item.end };
        items.push(item.value);
        end = item.end;
      }
      return { value: items, end };
    }
    default:
      throw new Error(`unexpected reply type "${type}" from Redis`);
  }
}
