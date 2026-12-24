# netgsm-sms-otp

Secure SMS one-time passwords for Node.js, sent through [Netgsm](https://www.netgsm.com.tr)'s standard SMS API using ordinary SMS credits.

- **No plaintext codes.** Only salted HMAC-SHA256 hashes are stored, and phone numbers never reach the store.
- **Abuse limits built in.** Attempt limit, resend cooldown and per-phone rate limit, all safe under concurrency.
- **Pluggable.** In-memory and Redis stores included; bring your own store, HTTP transport or SMS provider.
- **Zero runtime dependencies.** TypeScript types, ESM and CommonJS.

This is an independent project, not an official Netgsm product.

## Installation

```bash
npm install netgsm-sms-otp
```

Requires Node.js 22 or later, plus a Netgsm account with API access and an approved sender name.

## Quick start

Copy [`.env.example`](./.env.example) to `.env`, fill it in, and run your app with `node --env-file=.env app.js`. Generate `OTP_SECRET` with `openssl rand -hex 32`.

```ts
import { MemoryStore, NetgsmSmsClient, OtpService } from 'netgsm-sms-otp';

const otp = new OtpService({
  sms: new NetgsmSmsClient({
    username: process.env.NETGSM_USERNAME!,
    password: process.env.NETGSM_PASSWORD!,
    header: process.env.NETGSM_HEADER!,
  }),
  store: new MemoryStore(), // use RedisStore in production
  secret: process.env.OTP_SECRET!,
});

const sent = await otp.send('05XX XXX XX XX', { purpose: 'login' });
if (!sent.ok) {
  console.log(`${sent.reason}: retry in ${sent.retryAfterSeconds}s`);
}

const result = await otp.verify('05XX XXX XX XX', codeFromUser, { purpose: 'login' });
if (result.ok) {
  console.log(`Verified ${result.phone}`); // +905XXXXXXXXX
} else {
  console.log(result.reason); // invalid_code | too_many_attempts | no_active_code
}
```

CommonJS works too: `const { OtpService } = require('netgsm-sms-otp')`.

### Redis

`MemoryStore` loses its state on restart and is not shared between processes. With more than one instance, use Redis with either common client:

```ts
import { Redis } from 'ioredis';
import { fromIoRedis, RedisStore } from 'netgsm-sms-otp';

const store = new RedisStore(fromIoRedis(new Redis(process.env.REDIS_URL!)));
```

```ts
import { createClient } from 'redis';
import { fromNodeRedis, RedisStore } from 'netgsm-sms-otp';

const client = await createClient({ url: process.env.REDIS_URL! }).connect();
const store = new RedisStore(fromNodeRedis(client));
```

For any other client, pass an object with `command(args: string[]): Promise<unknown>`.

### Custom message

```ts
new OtpService({
  // ...
  message: ({ code, ttlSeconds }) => `Doğrulama kodunuz: ${code}. ${ttlSeconds} saniye geçerlidir.`,
});
```

Set `encoding: 'TR'` on `NetgsmSmsClient` when the text contains Turkish characters. This can shorten the per-SMS character limit.

### Handling delivery errors

Limits and wrong codes are returned as results. Invalid phone numbers and delivery failures are thrown.

```ts
import { InvalidPhoneNumberError, NetgsmError } from 'netgsm-sms-otp';

try {
  await otp.send(phone);
} catch (error) {
  if (error instanceof InvalidPhoneNumberError) {
    // Ask the user to correct the number.
  } else if (error instanceof NetgsmError) {
    console.error(error.reason, error.code, error.httpStatus);
    // If error.mayHaveBeenSent, the SMS can still arrive and its code will work.
  } else {
    throw error;
  }
}
```

### Testing your app

Inject a fake transport to exercise the real client without sending anything:

```ts
const sms = new NetgsmSmsClient({
  username: 'test',
  password: 'test',
  header: 'TEST',
  transport: async () => ({ status: 200, body: '{"code":"00","jobid":"1"}' }),
});
```

## API reference

### `new OtpService(options)`

| Option | Default | Description |
| --- | --- | --- |
| `sms` | required | An `SmsSender`, such as `NetgsmSmsClient` |
| `store` | required | An `OtpStore`, such as `RedisStore` |
| `secret` | required | HMAC key, at least 32 characters |
| `length` | `6` | Digits per code, 4 to 10 |
| `ttlSeconds` | `180` | Code lifetime |
| `maxAttempts` | `5` | Verification attempts per code |
| `resendCooldownSeconds` | `60` | Minimum gap between messages to one phone; `0` disables it |
| `rateLimit` | `{ max: 5, windowSeconds: 3600 }` | Messages per phone in a fixed window |
| `message` | English text | `({ code, ttlSeconds, purpose }) => string` |
| `keyPrefix` | `'netgsm-otp'` | Prefix for store keys |

**`send(phone, { purpose? })`** sends a new code and replaces any earlier one for the same phone and purpose. Resolves to one of:

- `{ ok: true, phone, expiresAt, messageId }`
- `{ ok: false, reason: 'cooldown' | 'rate_limited', retryAfterSeconds }`

**`verify(phone, code, { purpose? })`** resolves to one of:

- `{ ok: true, phone }`. The code is now used up.
- `{ ok: false, reason: 'invalid_code', remainingAttempts }`
- `{ ok: false, reason: 'too_many_attempts' }`. The code is locked; request a new one.
- `{ ok: false, reason: 'no_active_code' }`. Never sent, expired, used or replaced.

A code only verifies for the `purpose` it was sent for. The cooldown and rate limit are shared by all purposes.

### `new NetgsmSmsClient(options)`

| Option | Default | Description |
| --- | --- | --- |
| `username`, `password` | required | API credentials |
| `header` | required | Approved sender name, case-sensitive |
| `encoding` | not sent | `'TR'` or `'ASCII'` |
| `iysFilter`, `appName` | not sent | Passed through as `iysfilter` and `appname` |
| `baseUrl` | `https://api.netgsm.com.tr` | Must be HTTPS, except on loopback |
| `timeoutMs` | `10000` | Per attempt |
| `maxRetries` | `2` | Extra attempts for transient failures |
| `retryDelayMs` | `300` | Base for exponential backoff with jitter |
| `retryUncertain` | `false` | Also retry when the first message may have been sent |
| `transport` | `fetchTransport` | `(request) => Promise<{ status, body }>` |

**`send(phone, message)`** resolves to `{ id }`, Netgsm's job id. This means Netgsm accepted the message, not that it was delivered.

By default, a failure is retried only when Netgsm rejected the message or was never reached, so retries should not send or bill twice. Timeouts and dropped connections are not retried.

### `NetgsmError`

Has `reason`, `code`, `httpStatus`, `retryable` and `mayHaveBeenSent`.

| `reason` | Netgsm code | Meaning |
| --- | --- | --- |
| `invalid_message` | 20 | Text is invalid or too long |
| `auth` | 30 | Bad credentials, no API access, or IP not allowed |
| `invalid_header` | 40 | Sender name is not defined |
| `iys` | 50, 51 | İYS configuration problem |
| `invalid_request` | 70 | A parameter is wrong or missing |
| `rate_limited` | 80, 85 | Netgsm's sending limits |
| `server_error` | 100, 101 | Failure on Netgsm's side |
| `timeout`, `network` | none | No usable response |
| `unknown` | any other | Unrecognised response |

### Other exports

- `normalizeTurkishPhone(input)` returns `+905XXXXXXXXX` or throws `InvalidPhoneNumberError`. It accepts `+90`, `0090`, `90`, `0` or no prefix. Mobile numbers only.
- `generateOtp(length = 6)` returns a numeric string from `crypto.randomInt`.
- `MemoryStore`, `RedisStore`, `fromIoRedis`, `fromNodeRedis`.
- `SmsSendError` is the base class to throw from a custom `SmsSender`.
- `OtpStore` is the interface for custom stores. **Its methods must be atomic**; see [`src/store.ts`](./src/store.ts).

## Security notes

- **Protect `secret`.** A 6-digit code has only a million possibilities, so anyone holding both the store contents and the secret can recover live codes. Keep the secret out of the store. Changing it invalidates active codes and resets limits.
- **Add per-IP limits.** This library limits per phone. It cannot stop someone from requesting codes for many different numbers, which costs you credits. Limit by IP or session, and consider a CAPTCHA, in front of `send`.
- **Bind verification to a session.** Anyone who can call `verify` for a phone can use up its attempts. Keep the phone number in the server-side session that requested the code instead of trusting the client to resend it.
- **Set a `purpose` for each flow**, so a login code cannot authorise a password reset.
- **Store failures throw.** If Redis is down, nothing is sent or verified.
- **Don't log message text.** It contains the code. Errors from this library never include codes, credentials or phone numbers.
- **SMS is a weak factor.** It is exposed to SIM swapping and interception; prefer passkeys or TOTP for high-value accounts.

To report a vulnerability, please contact the maintainers privately rather than opening a public issue.

## Netgsm API version

The client uses `POST /sms/rest/v2/send`. Netgsm's own SDK now also offers a newer v3 API and marks its v2 methods as deprecated, with [no retirement date announced](https://github.com/netgsm/netgsm-sms-js/blob/main/MIGRATION.md) for v2. If you need v3, implement the one-method `SmsSender` interface.

## Development

```bash
npm ci
npm run check
```

`check` runs the typecheck, tests and build. Set `REDIS_URL` to also run the store tests against a real Redis server.

## License

[MIT](./LICENSE)
