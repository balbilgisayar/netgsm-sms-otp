import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  InvalidPhoneNumberError,
  NetgsmError,
  NetgsmSmsClient,
  type HttpResponse,
  type HttpTransport,
  type NetgsmSmsClientOptions,
} from '../src/index.js';

const reply = (body: unknown, status = 200): HttpResponse => ({
  status,
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const success = reply({ code: '00', jobid: 'job-1', description: 'queued' });

function setup(options: Partial<NetgsmSmsClientOptions> = {}) {
  const transport = vi.fn<HttpTransport>();
  const client = new NetgsmSmsClient({
    username: 'test-user',
    password: 'test-pass',
    header: 'TESTHEADER',
    retryDelayMs: 0,
    transport,
    ...options,
  });
  const send = () => client.send('+905000000000', 'hello');
  const fail = () =>
    send().then(
      () => expect.unreachable('expected a rejection'),
      (error: NetgsmError) => {
        expect(error).toBeInstanceOf(NetgsmError);
        return error;
      },
    );
  return { transport, client, send, fail };
}

describe('NetgsmSmsClient requests', () => {
  it('posts the documented payload and returns the job id', async () => {
    const { transport, send } = setup();
    transport.mockResolvedValue(success);
    expect(await send()).toEqual({ id: 'job-1' });

    const request = transport.mock.calls[0]![0];
    expect(request.url).toBe('https://api.netgsm.com.tr/sms/rest/v2/send');
    expect(request.method).toBe('POST');
    expect(request.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from('test-user:test-pass').toString('base64')}`,
    });
    expect(JSON.parse(request.body)).toEqual({
      msgheader: 'TESTHEADER',
      messages: [{ msg: 'hello', no: '5000000000' }],
    });
  });

  it('includes optional fields only when set', async () => {
    const { transport, send } = setup({ encoding: 'TR', iysFilter: '0', appName: 'app' });
    transport.mockResolvedValue(success);
    await send();
    expect(JSON.parse(transport.mock.calls[0]![0].body)).toMatchObject({
      encoding: 'TR',
      iysfilter: '0',
      appname: 'app',
    });
  });

  it('rejects an invalid number without calling the API', async () => {
    const { transport, client } = setup();
    await expect(client.send('123', 'hello')).rejects.toThrow(InvalidPhoneNumberError);
    expect(transport).not.toHaveBeenCalled();
  });

  it('validates options', () => {
    expect(() => setup({ username: '' })).toThrow(/username/);
    expect(() => setup({ password: '' })).toThrow(/password/);
    expect(() => setup({ header: '' })).toThrow(/header/);
    expect(() => setup({ baseUrl: 'http://example.com' })).toThrow(/HTTPS/);
    expect(() => setup({ timeoutMs: 0 })).toThrow(RangeError);
    expect(() => setup({ maxRetries: -1 })).toThrow(RangeError);
  });

  it('does not expose credentials when logged', () => {
    const { client } = setup();
    expect(inspect(client, { showHidden: true, depth: 5 }) + JSON.stringify(client)).not.toMatch(
      /test-pass|Basic/,
    );
  });
});

describe('NetgsmSmsClient error mapping', () => {
  it.each([
    ['20', 'invalid_message', false],
    ['30', 'auth', false],
    ['40', 'invalid_header', false],
    ['50', 'iys', false],
    ['51', 'iys', false],
    ['70', 'invalid_request', false],
    ['80', 'rate_limited', true],
    ['85', 'rate_limited', false],
    ['100', 'server_error', true],
    ['101', 'server_error', true],
  ] as const)('maps code %s to %s', async (code, reason, retryable) => {
    for (const status of [200, 406]) {
      const { transport, fail } = setup();
      transport.mockResolvedValue(reply({ code, description: 'x' }, status));
      expect(await fail()).toMatchObject({
        code, reason, retryable, httpStatus: status, mayHaveBeenSent: false,
      });
      expect(transport).toHaveBeenCalledTimes(retryable ? 3 : 1);
    }
  });

  it.each([
    [401, 'auth', false, 1],
    [403, 'auth', false, 1],
    [429, 'rate_limited', false, 3],
    [503, 'server_error', false, 3],
    [500, 'server_error', true, 1],
    [504, 'server_error', true, 1],
    [404, 'unknown', true, 1],
  ] as const)('maps bare HTTP %i to %s', async (status, reason, mayHaveBeenSent, calls) => {
    const { transport, fail } = setup();
    transport.mockResolvedValue(reply('<html></html>', status));
    expect(await fail()).toMatchObject({ reason, mayHaveBeenSent, code: undefined });
    expect(transport).toHaveBeenCalledTimes(calls);
  });

  it.each(['', 'null', '[]', '"00"', '{"code":"999"}'])(
    'treats HTTP 200 with body %j as unknown, not success',
    async (body) => {
      const { transport, fail } = setup();
      transport.mockResolvedValue(reply(body));
      expect(await fail()).toMatchObject({ reason: 'unknown', mayHaveBeenSent: true });
    },
  );
});

describe('NetgsmSmsClient retries and timeouts', () => {
  const socketError = (code: string) =>
    Object.assign(new TypeError('fetch failed'), { cause: { code } });

  it('retries transient failures until one succeeds', async () => {
    const { transport, send } = setup();
    transport
      .mockRejectedValueOnce(socketError('ECONNREFUSED'))
      .mockResolvedValueOnce(reply({ code: '80' }))
      .mockResolvedValueOnce(success);
    expect(await send()).toEqual({ id: 'job-1' });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('honours maxRetries: 0', async () => {
    const { transport, fail } = setup({ maxRetries: 0 });
    transport.mockResolvedValue(reply({ code: '80' }));
    await fail();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('does not retry a dropped connection by default', async () => {
    const { transport, fail } = setup();
    const cause = socketError('ECONNRESET');
    transport.mockRejectedValue(cause);
    expect(await fail()).toMatchObject({ reason: 'network', mayHaveBeenSent: true, cause });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('times out, aborts the request and does not resend by default', async () => {
    const { transport, fail } = setup({ timeoutMs: 20 });
    transport.mockReturnValue(new Promise(() => {})); // ignores the signal
    expect(await fail()).toMatchObject({ reason: 'timeout', mayHaveBeenSent: true });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]![0].signal.aborted).toBe(true);
  });

  it('reports a timeout even when the transport rejects on abort', async () => {
    const { transport, fail } = setup({ timeoutMs: 20 });
    transport.mockImplementation(
      ({ signal }) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    );
    expect(await fail()).toMatchObject({ reason: 'timeout' });
  });

  it('retries uncertain failures when asked, and remembers the uncertainty', async () => {
    const { transport, fail } = setup({ retryUncertain: true });
    transport
      .mockRejectedValueOnce(socketError('ECONNRESET'))
      .mockResolvedValueOnce(reply({ code: '30' }));
    expect(await fail()).toMatchObject({ reason: 'auth', mayHaveBeenSent: true });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('works over real HTTP with the default transport and refuses redirects', async () => {
    let redirect = false;
    let hits = 0;
    const server = createServer((req, res) => {
      hits++;
      if (redirect) return void res.writeHead(307, { Location: '/elsewhere' }).end();
      expect(req.url).toBe('/sms/rest/v2/send');
      res.end(success.body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = new NetgsmSmsClient({
        username: 'test-user',
        password: 'test-pass',
        header: 'TESTHEADER',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
      });
      expect(await client.send('5000000000', 'hello')).toEqual({ id: 'job-1' });
      redirect = true;
      await expect(client.send('5000000000', 'hello')).rejects.toMatchObject({ reason: 'network' });
      expect(hits).toBe(2);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
