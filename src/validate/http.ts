import net from 'node:net';

/** A keep-alive connection that sends one GET at a time and returns the X-Limit header. */
export class LimitClient {
  private buffer = '';
  private pending: { resolve: (status: string) => void; reject: (error: Error) => void } | undefined;

  private constructor(private readonly socket: net.Socket) {
    socket.setNoDelay(true);
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => this.onData(chunk));
    const fail = (error: Error): void => {
      this.pending?.reject(error);
      this.pending = undefined;
    };
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('nginx closed the connection')));
  }

  static connect(host: string, port: number): Promise<LimitClient> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, host, () => {
        socket.off('error', reject);
        resolve(new LimitClient(socket));
      });
      socket.once('error', reject);
    });
  }

  get(path: string, userAgent = 'v'): Promise<string> {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.socket.write(`GET ${path} HTTP/1.1\r\nHost: v\r\nUser-Agent: ${userAgent}\r\n\r\n`);
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    const end = this.buffer.indexOf('\r\n\r\n');
    if (end < 0) return;
    const head = this.buffer.slice(0, end);
    const length = Number(/\r\ncontent-length: (\d+)/i.exec(head)?.[1] ?? 0);
    if (this.buffer.length < end + 4 + length) return;
    this.buffer = this.buffer.slice(end + 4 + length);
    const pending = this.pending;
    this.pending = undefined;
    pending?.resolve(/\r\nx-limit: (\w+)/i.exec(head)?.[1] ?? 'NONE');
  }
}
