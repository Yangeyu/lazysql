import { expect, test } from 'bun:test';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { createDataSource } from '../../registry.ts';
import { unwrap } from '../../../../shared/Result.ts';

/** Only the RESP2 connection commands are supported; HELLO and INFO are rejected. */
const serveRedis = async (reject?: { command: string; message: string }) => {
  const commands: string[][] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const parsed = parseCommand(buffer);
        if (!parsed) break;
        buffer = buffer.subarray(parsed.bytes);
        const [command = '', ...args] = parsed.args;
        const name = command.toUpperCase();
        commands.push([name, ...args]);
        const reply = name === reject?.command ? `-${reject.message}`
          : name === 'AUTH' || name === 'SELECT' ? '+OK'
          : name === 'PING' ? '+PONG'
          : `-ERR unknown command '${name}'`;
        socket.write(`${reply}\r\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    commands,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

/** Parse one complete array of bulk strings, retaining partial TCP frames. */
const parseCommand = (buffer: Buffer): { args: string[]; bytes: number } | null => {
  const header = buffer.indexOf('\r\n');
  if (header < 0) return null;
  const count = Number(buffer.toString('utf8', 1, header));
  const args: string[] = [];
  let offset = header + 2;
  for (let i = 0; i < count; i++) {
    const end = buffer.indexOf('\r\n', offset);
    if (end < 0) return null;
    const length = Number(buffer.toString('utf8', offset + 1, end));
    const start = end + 2;
    if (buffer.length < start + length + 2) return null;
    args.push(buffer.toString('utf8', start, start + length));
    offset = start + length + 2;
  }
  return { args, bytes: offset };
};

test('RESP2 authenticates and selects DB25 without HELLO or INFO', async () => {
  const server = await serveRedis();
  const source = unwrap(await createDataSource({
    id: 'legacy', name: 'Legacy Redis', driver: 'redis',
    options: { host: '127.0.0.1', port: server.port, password: 'test-only', db: 25 },
  }));
  try {
    expect((await source.connect()).ok).toBe(true);
    expect(server.commands).toEqual([
      ['AUTH', 'test-only'], ['SELECT', '25'], ['PING'],
    ]);
    expect(await source.ping()).toBe(true);
    await source.disconnect();
    expect(await source.ping()).toBe(false);
  } finally {
    await source.disconnect();
    await server.close();
  }
});

for (const rejection of [
  { command: 'AUTH', message: 'ERR invalid password' },
  { command: 'SELECT', message: 'ERR DB index is out of range' },
]) {
  test(`${rejection.command} failure returns the server error, not a usable connection`, async () => {
    const server = await serveRedis(rejection);
    const source = unwrap(await createDataSource({
      id: 'failure', name: 'Failure', driver: 'redis',
      options: { host: '127.0.0.1', port: server.port, password: 'test-only', db: 25 },
    }));
    try {
      const result = await source.connect();
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.message).toContain(rejection.message);
      expect(await source.ping()).toBe(false);
    } finally {
      await source.disconnect();
      await server.close();
    }
  });
}
