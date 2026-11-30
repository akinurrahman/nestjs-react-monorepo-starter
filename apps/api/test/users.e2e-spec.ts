import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Role } from '@starter/shared';
import request from 'supertest';
import { createSwaggerDocument } from './../src/config/swagger.config.js';
import type { PrismaService } from './../src/database/prisma.service.js';
import type { UsersTransaction } from './../src/users/users.repository.js';
import {
  cookieHeader,
  createApp,
  createUser,
  login,
  loginCookie,
  PASSWORD,
  refresh,
  sessionIdOf,
  uniqueEmail,
} from './auth-helpers.js';
import { readTestDatabaseUrl, truncateAppTables } from './test-db.js';

const UNKNOWN_ID = '019a0000-0000-7000-8000-000000000000';
const NEW_PASSWORD = 'a brand new password';

let app: NestExpressApplication;
let prisma: PrismaService;

// The last admin rules count every admin in the database, so each test
// starts from an empty one.
beforeEach(async () => {
  await truncateAppTables(readTestDatabaseUrl());
  ({ app, prisma } = await createApp());
});

afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

const api = () => request(app.getHttpServer());

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function signIn(
  options: { role?: Role; name?: string; email?: string } = {},
) {
  const user = await createUser(prisma, { role: 'ADMIN', ...options });
  const { accessToken, cookie } = await loginCookie(app, user.email);
  return { user, token: accessToken, cookie, headers: bearer(accessToken) };
}

const signInAdmin = () => signIn({ role: 'ADMIN' });
const signInUser = () => signIn({ role: 'USER' });

async function isRevoked(cookie: string): Promise<boolean> {
  const session = await prisma.session.findUniqueOrThrow({
    where: { id: sessionIdOf(cookie) },
  });
  return session.revokedAt !== null;
}

// RolesGuard only lets an active admin through, so the last admin rules are
// reached when a concurrent request disables the caller after the guard has
// passed. This disables the caller in that window, on the next role check.
async function disableAfterRoleCheck(callerId: string) {
  const { SessionsRepository } =
    await import('./../src/auth/sessions.repository.js');
  const sessions = app.get(SessionsRepository);
  const findAccess = sessions.findAccess.bind(sessions);
  vi.spyOn(sessions, 'findAccess').mockImplementationOnce(async (id) => {
    const access = await findAccess(id);
    await prisma.user.update({
      where: { id: callerId },
      data: { isActive: false },
    });
    return access;
  });
}

// Under the 5s test timeout, so a stuck hold fails with its own message.
const HOLD_TIMEOUT_MS = 2000;

// Holds the next two requests right after `read`, the pre-check the rule
// under test reads, so both have read before either writes. For the race
// tests. The auth and role checks run before it. It releases on either:
// - both requests are at the hold: nothing kept them apart;
// - one is at the hold and the other waits on a Postgres lock: the lock
//   under test keeps the second out of the read, so waiting for both would
//   hang. The lock wait is read from pg_stat_activity.
// After the requests, call expectReleased(): a hold that neither condition
// released gives up after HOLD_TIMEOUT_MS and fails the test there.
async function holdAfterRead(read: 'findByEmail' | 'lockActiveAdminIds') {
  const { UsersRepository } =
    await import('./../src/users/users.repository.js');
  const users = app.get(UsersRepository);
  const transaction = users.transaction.bind(users);
  let arrived = 0;
  let timedOut = false;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));

  const releaseOnLockWait = async () => {
    const deadline = Date.now() + HOLD_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting > 0 || arrived === 2) return release();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    timedOut = true;
    release();
  };

  const held = async <T>(result: Promise<T>): Promise<T> => {
    const value = await result;
    arrived += 1;
    if (arrived === 2) release();
    else void releaseOnLockWait();
    await released;
    return value;
  };

  const wrap = (tx: UsersTransaction): UsersTransaction =>
    read === 'findByEmail'
      ? { ...tx, findByEmail: (email) => held(tx.findByEmail(email)) }
      : { ...tx, lockActiveAdminIds: () => held(tx.lockActiveAdminIds()) };

  vi.spyOn(users, 'transaction').mockImplementation((run) =>
    transaction((tx) => run(wrap(tx))),
  );

  return {
    expectReleased: () =>
      expect(
        timedOut,
        `hold after ${read} not released in ${HOLD_TIMEOUT_MS}ms: the second request neither reached it nor waited on a lock`,
      ).toBe(false),
  };
}

function expectNoSecrets(res: request.Response) {
  expect(res.text).not.toContain('passwordHash');
  expect(res.text).not.toContain('$argon2');
}

// The checks every admin route shares: no token, a USER token, a bad id.
// Users has no hidden rows: every admin sees every user, so there is no
// ownership matrix.
describe.each([
  ['GET', '/api/users'],
  ['GET', `/api/users/${UNKNOWN_ID}`],
  ['POST', '/api/users'],
  ['PATCH', `/api/users/${UNKNOWN_ID}`],
  ['POST', `/api/users/${UNKNOWN_ID}/disable`],
  ['POST', `/api/users/${UNKNOWN_ID}/enable`],
  ['POST', `/api/users/${UNKNOWN_ID}/password`],
] as const)('%s %s (access)', (method, path) => {
  const send = () =>
    method === 'GET'
      ? api().get(path)
      : method === 'POST'
        ? api().post(path)
        : api().patch(path);

  it('answers 401 without a token', async () => {
    await send().expect(401).expect({
      statusCode: 401,
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  });

  it('answers 403 for a USER token', async () => {
    const { headers } = await signInUser();
    await send().set(headers).expect(403).expect({
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Access denied',
    });
  });
});

// The body is valid for the route, so the id is the only error.
describe.each([
  ['GET', '/api/users/not-a-uuid', undefined],
  ['PATCH', '/api/users/not-a-uuid', { name: 'x' }],
  ['POST', '/api/users/not-a-uuid/disable', undefined],
  ['POST', '/api/users/not-a-uuid/enable', undefined],
  ['POST', '/api/users/not-a-uuid/password', { password: NEW_PASSWORD }],
] as const)('%s %s (bad id)', (method, path, body) => {
  it('answers 400 on the id', async () => {
    const { headers } = await signInAdmin();
    const req =
      method === 'GET'
        ? api().get(path)
        : method === 'POST'
          ? api().post(path)
          : api().patch(path);

    const res = await req.set(headers).send(body).expect(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [expect.objectContaining({ path: 'id' })],
    });
  });
});

// The web's msw fake answers in the same order, so its specs see what the
// api would send.
describe.each([
  ['PATCH', '/api/users/not-a-uuid'],
  ['POST', '/api/users/not-a-uuid/password'],
] as const)('%s %s (bad id and bad body)', (method, path) => {
  it('answers 400 on the body, before the id', async () => {
    const { headers } = await signInAdmin();
    const req = method === 'POST' ? api().post(path) : api().patch(path);

    const res = await req.set(headers).send({ bogus: 1 }).expect(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(res.body.errors).toContainEqual(
      expect.objectContaining({ code: 'unrecognized_keys' }),
    );
    expect(res.body.errors).not.toContainEqual(
      expect.objectContaining({ path: 'id' }),
    );
  });
});

describe.each([
  ['GET', ''],
  ['PATCH', ''],
  ['POST', '/disable'],
  ['POST', '/enable'],
  ['POST', '/password'],
] as const)('%s /api/users/:id%s (unknown id)', (method, suffix) => {
  it('answers 404 USER_NOT_FOUND', async () => {
    const { headers } = await signInAdmin();
    const path = `/api/users/${UNKNOWN_ID}${suffix}`;
    const req =
      method === 'GET'
        ? api().get(path)
        : method === 'POST'
          ? api().post(path)
          : api().patch(path);

    await req
      .set(headers)
      .send(suffix === '/password' ? { password: NEW_PASSWORD } : { name: 'x' })
      .expect(404)
      .expect({
        statusCode: 404,
        code: 'USER_NOT_FOUND',
        message: 'User not found',
      });
  });
});

describe('UsersRepository.recordLogin', () => {
  it('returns null for a missing user', async () => {
    const { UsersRepository } =
      await import('./../src/users/users.repository.js');
    const users = app.get(UsersRepository);

    await expect(users.recordLogin(UNKNOWN_ID, new Date())).resolves.toBeNull();
  });
});

// An access token keeps the role it was signed with. Admin routes check the
// database, so a token that outlives a demotion, a disable or a logout
// stops working there at once.
describe('Admin routes with a stale access token', () => {
  async function twoAdmins() {
    const a = await signInAdmin();
    const b = await signInAdmin();
    return { a, b };
  }

  it('answers 403 to a demoted admin creating an ADMIN or disabling one', async () => {
    const { a, b } = await twoAdmins();
    await api()
      .patch(`/api/users/${a.user.id}`)
      .set(b.headers)
      .send({ role: 'USER' })
      .expect(200);

    const forbidden = {
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'Access denied',
    };
    await api()
      .post('/api/users')
      .set(a.headers)
      .send({
        email: uniqueEmail(),
        name: 'Sneaky',
        role: 'ADMIN',
        password: NEW_PASSWORD,
      })
      .expect(403)
      .expect(forbidden);
    await api()
      .post(`/api/users/${b.user.id}/disable`)
      .set(a.headers)
      .expect(403)
      .expect(forbidden);

    expect(await prisma.user.count({ where: { role: 'ADMIN' } })).toBe(1);
    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: b.user.id },
    });
    expect(stored.isActive).toBe(true);
  });

  it('answers 401 to a disabled admin', async () => {
    const { a, b } = await twoAdmins();
    await api()
      .post(`/api/users/${a.user.id}/disable`)
      .set(b.headers)
      .expect(200);

    await api().get('/api/users').set(a.headers).expect(401).expect({
      statusCode: 401,
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
    await api()
      .post(`/api/users/${b.user.id}/disable`)
      .set(a.headers)
      .expect(401);
  });

  // The disable route also revokes the sessions; this one does not, so the
  // active flag is the only thing that stops the token.
  it('answers 401 to an inactive admin whose session is still live', async () => {
    const admin = await signInAdmin();
    await prisma.user.update({
      where: { id: admin.user.id },
      data: { isActive: false },
    });

    await api().get('/api/users').set(admin.headers).expect(401);
  });

  it('answers 401 to the token of a revoked session', async () => {
    const admin = await signInAdmin();
    await api()
      .post('/api/auth/logout')
      .set('Cookie', cookieHeader(admin.cookie))
      .expect(204);

    await api().get('/api/users').set(admin.headers).expect(401).expect({
      statusCode: 401,
      code: 'UNAUTHORIZED',
      message: 'Authentication required',
    });
  });

  it('keeps serving the token of a live session', async () => {
    const admin = await signInAdmin();
    await loginCookie(app, admin.user.email);

    await api().get('/api/users').set(admin.headers).expect(200);
  });
});

// This guards the outcome: exactly one of two admins demoting each other
// wins and the other gets LAST_ADMIN, in either order. It guards the outcome
// and only sometimes catches a missing lock elsewhere: whether two requests
// interleave inside the rule is timing. Here both are held right after the
// active admin read (the lock), so both pass the role check before either
// writes and the loser cannot turn into a 401 or 403. With the lock, the
// second waits on it and the first is let go; without it, both read two
// admins. On the machine that wrote it: failed 0 of 20 runs on the real
// code, 20 of 20 with FOR UPDATE removed. Not a guarantee elsewhere.
describe('Two admins demoting each other at once', () => {
  it('lets exactly one demotion through and answers LAST_ADMIN to the other', async () => {
    const a = await signInAdmin();
    const b = await signInAdmin();
    const hold = await holdAfterRead('lockActiveAdminIds');

    const [aDemotesB, bDemotesA] = await Promise.all([
      api()
        .patch(`/api/users/${b.user.id}`)
        .set(a.headers)
        .send({ role: 'USER' }),
      api()
        .patch(`/api/users/${a.user.id}`)
        .set(b.headers)
        .send({ role: 'USER' }),
    ]);

    hold.expectReleased();
    expect([aDemotesB.status, bDemotesA.status].sort((x, y) => x - y)).toEqual([
      200, 409,
    ]);
    const loser = aDemotesB.status === 409 ? aDemotesB : bDemotesA;
    expect(loser.body).toMatchObject({ code: 'LAST_ADMIN' });
    expect(await prisma.user.count({ where: { role: 'ADMIN' } })).toBe(1);
  });
});

// This guards the outcome: of two creates with one email, one is stored and
// the other answers 409, never 500. The service check reads, then writes, so
// it is a race by itself; the unique index is the real guard, answered with
// CONFLICT, and either code is right. The requests are sent at once with no
// hold: the password hash between the check and the write makes them overlap.
// It guards the outcome and only sometimes catches a missing guard. On the
// machine that wrote it: failed 0 of 20 runs on the real code, 20 of 20 with
// the unique violation no longer mapped to 409. Not a guarantee elsewhere.
describe('Two creates with one email at once', () => {
  it('stores one user and answers 409 to the other', async () => {
    const { headers } = await signInAdmin();
    const email = uniqueEmail();
    const create = () =>
      api()
        .post('/api/users')
        .set(headers)
        .send({ email, name: 'Twin', role: 'USER', password: NEW_PASSWORD });

    const [a, b] = await Promise.all([create(), create()]);

    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(['EMAIL_TAKEN', 'CONFLICT']).toContain(
      (loser.body as { code: string }).code,
    );
    expect(await prisma.user.count({ where: { email } })).toBe(1);
  });
});

// This guards the outcome: of two updates giving two users one email, one is
// stored and the other answers 409, never 500. As with the creates, the
// service check reads, then writes; the unique index is the real guard,
// answered with CONFLICT, and either code is right. Unlike the creates there
// is no slow hash between the check and the write, so two requests sent at
// once ran one after the other: both are held right after the email check
// read, so both find the email free before either writes. It guards the
// outcome and only sometimes catches a missing guard. On the machine that
// wrote it: failed 0 of 20 runs on the real code, 20 of 20 with the unique
// violation no longer mapped to 409. Not a guarantee elsewhere.
describe('Two updates to one email at once', () => {
  it('stores the email on one user and answers 409 to the other', async () => {
    const { headers } = await signInAdmin();
    const first = await createUser(prisma);
    const second = await createUser(prisma);
    const email = uniqueEmail();
    const hold = await holdAfterRead('findByEmail');
    const update = (id: string) =>
      api().patch(`/api/users/${id}`).set(headers).send({ email });

    const [a, b] = await Promise.all([update(first.id), update(second.id)]);

    hold.expectReleased();
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(['EMAIL_TAKEN', 'CONFLICT']).toContain(
      (loser.body as { code: string }).code,
    );
    expect(await prisma.user.count({ where: { email } })).toBe(1);
  });
});

// Postgres rejects a NUL byte in text, so without the schema check each of
// these was a 500.
describe('NUL byte in user text', () => {
  const NUL_NAME = { name: 'A\0da' };

  it.each([
    [
      'GET /api/users?search',
      async () => {
        const { headers } = await signInAdmin();
        return api().get('/api/users?search=a%00b').set(headers);
      },
      'search',
      'Search contains a character that is not allowed',
    ],
    [
      'POST /api/users name',
      async () => {
        const { headers } = await signInAdmin();
        return api()
          .post('/api/users')
          .set(headers)
          .send({
            email: uniqueEmail(),
            role: 'USER',
            password: NEW_PASSWORD,
            ...NUL_NAME,
          });
      },
      'name',
      'Name contains a character that is not allowed',
    ],
    [
      'PATCH /api/users/me name',
      async () => {
        const { headers } = await signInUser();
        return api().patch('/api/users/me').set(headers).send(NUL_NAME);
      },
      'name',
      'Name contains a character that is not allowed',
    ],
    [
      'PATCH /api/users/:id name',
      async () => {
        const { headers } = await signInAdmin();
        const user = await createUser(prisma);
        return api().patch(`/api/users/${user.id}`).set(headers).send(NUL_NAME);
      },
      'name',
      'Name contains a character that is not allowed',
    ],
  ])('answers 400 on %s', async (_, send, path, message) => {
    const res = await send();

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      statusCode: 400,
      code: 'VALIDATION_FAILED',
      message: 'Validation failed',
      errors: [{ path, message, code: 'custom' }],
    });
  });
});

describe('GET /api/users', () => {
  it('pages newest first with the pagination fields', async () => {
    const { headers, user: admin } = await signInAdmin();
    const first = await createUser(prisma);
    const second = await createUser(prisma);
    const third = await createUser(prisma);

    const res = await api()
      .get('/api/users?page=1&limit=2')
      .set(headers)
      .expect(200);

    const body = res.body as {
      data: { id: string }[];
      pagination: Record<string, unknown>;
    };
    expect(body.data.map((u) => u.id)).toEqual([third.id, second.id]);
    expect(body.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 4,
      totalPages: 2,
      hasPrevious: false,
      hasNext: true,
    });
    expectNoSecrets(res);

    const page2 = await api()
      .get('/api/users?page=2&limit=2')
      .set(headers)
      .expect(200);
    expect((page2.body as typeof body).data.map((u) => u.id)).toEqual([
      first.id,
      admin.id,
    ]);
  });

  it('returns the public shape of each user', async () => {
    const { headers, user } = await signInAdmin();

    const res = await api().get('/api/users').set(headers).expect(200);

    // Signing in set it, so the row read before the login is stale here.
    const { lastLoginAt } = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    expect(lastLoginAt).not.toBeNull();
    expect((res.body as { data: unknown[] }).data).toEqual([
      {
        id: user.id,
        email: user.email,
        name: user.name,
        role: 'ADMIN',
        isActive: true,
        lastLoginAt: lastLoginAt!.toISOString(),
        createdAt: user.createdAt.toISOString(),
        updatedAt: user.updatedAt.toISOString(),
      },
    ]);
  });

  it('searches name or email, ignoring case', async () => {
    const { headers } = await signInAdmin();
    const byName = await createUser(prisma, { name: 'Ada Lovelace' });
    const byEmail = await createUser(prisma, {
      name: 'Bob',
      email: `bob.adams-${Date.now()}@example.com`,
    });
    await createUser(prisma, { name: 'Grace Hopper' });

    const res = await api()
      .get('/api/users?search=ADA')
      .set(headers)
      .expect(200);

    const ids = (res.body as { data: { id: string }[] }).data.map((u) => u.id);
    expect(ids.sort()).toEqual([byName.id, byEmail.id].sort());
  });

  it('treats LIKE wildcards in the search as plain text', async () => {
    const { headers } = await signInAdmin();
    const literal = await createUser(prisma, { name: '100% done' });

    for (const search of ['%25', '_']) {
      const res = await api()
        .get(`/api/users?search=${search}`)
        .set(headers)
        .expect(200);
      const ids = (res.body as { data: { id: string }[] }).data.map(
        (u) => u.id,
      );
      expect(ids).toEqual(search === '%25' ? [literal.id] : []);
    }
  });

  it('filters by one role and by two', async () => {
    const { headers, user: admin } = await signInAdmin();
    const user = await createUser(prisma);

    const one = await api()
      .get('/api/users?role=USER')
      .set(headers)
      .expect(200);
    expect(
      (one.body as { data: { id: string }[] }).data.map((u) => u.id),
    ).toEqual([user.id]);

    const two = await api()
      .get('/api/users?role=USER&role=ADMIN')
      .set(headers)
      .expect(200);
    expect(
      (two.body as { data: { id: string }[] }).data.map((u) => u.id).sort(),
    ).toEqual([admin.id, user.id].sort());
  });

  it('filters by isActive=true and isActive=false', async () => {
    const { headers, user: admin } = await signInAdmin();
    const inactive = await createUser(prisma, { isActive: false });

    const active = await api()
      .get('/api/users?isActive=true')
      .set(headers)
      .expect(200);
    expect(
      (active.body as { data: { id: string }[] }).data.map((u) => u.id),
    ).toEqual([admin.id]);

    const disabled = await api()
      .get('/api/users?isActive=false')
      .set(headers)
      .expect(200);
    expect(
      (disabled.body as { data: { id: string }[] }).data.map((u) => u.id),
    ).toEqual([inactive.id]);
  });

  it('answers past the last page with no rows and the real totals', async () => {
    const { headers } = await signInAdmin();
    await createUser(prisma);
    await createUser(prisma);

    const res = await api()
      .get('/api/users?page=3&limit=2')
      .set(headers)
      .expect(200);

    expect(res.body).toEqual({
      data: [],
      pagination: {
        page: 3,
        limit: 2,
        total: 3,
        totalPages: 2,
        hasPrevious: true,
        hasNext: false,
      },
    });
  });

  it.each([
    ['an empty search', 'search='],
    ['an unknown param', '_=123'],
  ])('answers %s with the same rows as no query', async (_, query) => {
    const { headers } = await signInAdmin();
    await createUser(prisma);

    const all = await api().get('/api/users').set(headers).expect(200);
    const res = await api().get(`/api/users?${query}`).set(headers).expect(200);

    expect(res.body).toEqual(all.body);
    expect((res.body as { data: unknown[] }).data).toHaveLength(2);
  });

  it.each([
    ['isActive=yes', 'isActive'],
    ['role=OWNER', 'role.0'],
    ['limit=0', 'limit'],
    ['page=abc', 'page'],
  ])('answers 400 for %s', async (query, path) => {
    const { headers } = await signInAdmin();

    const res = await api().get(`/api/users?${query}`).set(headers).expect(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [expect.objectContaining({ path })],
    });
  });

  it('documents the filters as query params', async () => {
    await app.init();
    const params = createSwaggerDocument(app).paths['/api/users']?.get
      ?.parameters as { name: string; schema: unknown }[];

    expect(params.map((p) => p.name).sort()).toEqual(
      ['isActive', 'limit', 'page', 'role', 'search'].sort(),
    );
    expect(params.find((p) => p.name === 'role')?.schema).toEqual({
      type: 'array',
      items: { type: 'string', enum: ['ADMIN', 'USER'] },
    });
    expect(params.find((p) => p.name === 'isActive')?.schema).toMatchObject({
      type: 'string',
    });
  });
});

describe('GET /api/users/:id', () => {
  it('returns the user', async () => {
    const { headers } = await signInAdmin();
    const user = await createUser(prisma);

    const res = await api()
      .get(`/api/users/${user.id}`)
      .set(headers)
      .expect(200);

    expect(res.body).toEqual({
      data: expect.objectContaining({ id: user.id, email: user.email }),
    });
    expectNoSecrets(res);
  });

  it('answers an uppercase id with the user and the id in lowercase', async () => {
    const { headers } = await signInAdmin();
    const user = await createUser(prisma);

    const res = await api()
      .get(`/api/users/${user.id.toUpperCase()}`)
      .set(headers)
      .expect(200);

    expect(res.body).toMatchObject({ data: { id: user.id } });
  });
});

describe('POST /api/users', () => {
  const body = () => ({
    email: `  New.${uniqueEmail().toUpperCase()} `,
    name: ' New User ',
    role: 'USER',
    password: NEW_PASSWORD,
  });

  it('creates the user, who can then log in', async () => {
    const { headers } = await signInAdmin();
    const input = body();

    const res = await api()
      .post('/api/users')
      .set(headers)
      .send(input)
      .expect(201);

    const email = input.email.trim().toLowerCase();
    expect(res.body).toEqual({
      data: {
        id: expect.any(String),
        email,
        name: 'New User',
        role: 'USER',
        isActive: true,
        lastLoginAt: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      },
    });
    expectNoSecrets(res);
    await api()
      .post('/api/auth/login')
      .send({ email, password: NEW_PASSWORD })
      .expect(200);
  });

  it('answers 409 EMAIL_TAKEN with a field error, whatever the case, creating nothing', async () => {
    const { headers } = await signInAdmin();
    const existing = await createUser(prisma);
    const before = await prisma.user.count();

    await api()
      .post('/api/users')
      .set(headers)
      .send({ ...body(), email: existing.email.toUpperCase() })
      .expect(409)
      .expect({
        statusCode: 409,
        code: 'EMAIL_TAKEN',
        message: 'Email is already in use',
        errors: [
          {
            path: 'email',
            message: 'Email is already in use',
            code: 'EMAIL_TAKEN',
          },
        ],
      });
    expect(await prisma.user.count()).toBe(before);
  });

  it.each([
    ['a short password', { password: 'x'.repeat(7) }, 'password'],
    ['an invalid email', { email: 'nope' }, 'email'],
    ['an unknown role', { role: 'OWNER' }, 'role'],
    ['an unknown field', { isActive: false }, ''],
  ])('answers 400 for %s, creating nothing', async (_, patch, path) => {
    const { headers } = await signInAdmin();
    const before = await prisma.user.count();

    const res = await api()
      .post('/api/users')
      .set(headers)
      .send({ ...body(), ...patch })
      .expect(400);
    expect(res.body).toMatchObject({
      code: 'VALIDATION_FAILED',
      errors: [expect.objectContaining({ path })],
    });
    expect(await prisma.user.count()).toBe(before);
  });
});

describe('PATCH /api/users/:id', () => {
  it('updates name and email', async () => {
    const { headers } = await signInAdmin();
    const user = await createUser(prisma);
    const email = uniqueEmail();

    const res = await api()
      .patch(`/api/users/${user.id}`)
      .set(headers)
      .send({ name: 'Renamed', email: email.toUpperCase() })
      .expect(200);

    expect(res.body).toMatchObject({ data: { name: 'Renamed', email } });
  });

  it('keeps sessions on a change that is not the role', async () => {
    const { headers } = await signInAdmin();
    const target = await signInUser();

    await api()
      .patch(`/api/users/${target.user.id}`)
      .set(headers)
      .send({ name: 'Renamed' })
      .expect(200);

    expect(await isRevoked(target.cookie)).toBe(false);
  });

  it('revokes the sessions of a user whose role changes', async () => {
    const { headers } = await signInAdmin();
    const target = await signInUser();

    await api()
      .patch(`/api/users/${target.user.id}`)
      .set(headers)
      .send({ role: 'ADMIN' })
      .expect(200)
      .expect((res) =>
        expect(res.body).toMatchObject({ data: { role: 'ADMIN' } }),
      );

    expect(await isRevoked(target.cookie)).toBe(true);
    await refresh(app, target.cookie).expect(401);
  });

  it('answers 409 EMAIL_TAKEN for another user email, changing nothing', async () => {
    const { headers, user: admin } = await signInAdmin();
    const target = await signInUser();
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: target.user.id },
    });

    const res = await api()
      .patch(`/api/users/${target.user.id}`)
      .set(headers)
      .send({ email: admin.email, name: 'Renamed' })
      .expect(409);
    expect(res.body).toMatchObject({
      code: 'EMAIL_TAKEN',
      errors: [{ path: 'email', code: 'EMAIL_TAKEN' }],
    });

    expect(
      await prisma.user.findUniqueOrThrow({ where: { id: target.user.id } }),
    ).toEqual(before);
    expect(await isRevoked(target.cookie)).toBe(false);
  });

  it.each([
    ['an empty body', {}],
    ['an unknown field', { isActive: false }],
    ['a password', { password: NEW_PASSWORD }],
  ])('answers 400 for %s, changing nothing', async (_, body) => {
    const { headers } = await signInAdmin();
    const user = await createUser(prisma);

    await api()
      .patch(`/api/users/${user.id}`)
      .set(headers)
      .send(body)
      .expect(400)
      .expect((res) =>
        expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' }),
      );

    expect(
      await prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
    ).toEqual(user);
  });

  it.each([
    ['their id', (id: string) => id],
    ['their id in uppercase', (id: string) => id.toUpperCase()],
  ])(
    'answers 403 CANNOT_CHANGE_OWN_ROLE for the caller by %s',
    async (_, spell) => {
      const { headers, user } = await signInAdmin();
      await createUser(prisma, { role: 'ADMIN' });

      await api()
        .patch(`/api/users/${spell(user.id)}`)
        .set(headers)
        .send({ role: 'USER' })
        .expect(403)
        .expect({
          statusCode: 403,
          code: 'CANNOT_CHANGE_OWN_ROLE',
          message: 'You cannot change your own role',
        });
    },
  );

  it('lets the caller resend their own role with other changes', async () => {
    const { headers, user } = await signInAdmin();

    await api()
      .patch(`/api/users/${user.id}`)
      .set(headers)
      .send({ role: 'ADMIN', name: 'Still Admin' })
      .expect(200);
  });

  // See disableAfterRoleCheck for how the caller gets here.
  it('answers 409 LAST_ADMIN when demoting the last active admin', async () => {
    const caller = await signInAdmin();
    const last = await createUser(prisma, { role: 'ADMIN' });
    await disableAfterRoleCheck(caller.user.id);

    await api()
      .patch(`/api/users/${last.id}`)
      .set(caller.headers)
      .send({ role: 'USER' })
      .expect(409)
      .expect({
        statusCode: 409,
        code: 'LAST_ADMIN',
        message: 'The last active admin cannot be disabled or demoted',
      });
  });
});

describe('POST /api/users/:id/disable', () => {
  it('disables the user, revokes their sessions and blocks login', async () => {
    const { headers } = await signInAdmin();
    const target = await signInUser();

    const res = await api()
      .post(`/api/users/${target.user.id}/disable`)
      .set(headers)
      .expect(200);

    expect(res.body).toMatchObject({ data: { isActive: false } });
    expect(await isRevoked(target.cookie)).toBe(true);
    await refresh(app, target.cookie).expect(401);
    await login(app, target.user.email)
      .expect(401)
      .expect((r) =>
        expect(r.body).toMatchObject({ code: 'INVALID_CREDENTIALS' }),
      );
  });

  it.each([
    ['their id', (id: string) => id],
    ['their id in uppercase', (id: string) => id.toUpperCase()],
  ])(
    'answers 403 CANNOT_DISABLE_SELF for the caller by %s',
    async (_, spell) => {
      const { headers, user } = await signInAdmin();
      await createUser(prisma, { role: 'ADMIN' });

      await api()
        .post(`/api/users/${spell(user.id)}/disable`)
        .set(headers)
        .expect(403)
        .expect({
          statusCode: 403,
          code: 'CANNOT_DISABLE_SELF',
          message: 'You cannot disable your own account',
        });
      const stored = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
      });
      expect(stored.isActive).toBe(true);
    },
  );

  it('answers an already disabled user with 200, changing nothing', async () => {
    const { headers } = await signInAdmin();
    const target = await signInUser();
    await prisma.user.update({
      where: { id: target.user.id },
      data: { isActive: false },
    });
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: target.user.id },
    });

    const res = await api()
      .post(`/api/users/${target.user.id}/disable`)
      .set(headers)
      .expect(200);

    expect(res.body).toMatchObject({
      data: { isActive: false, updatedAt: before.updatedAt.toISOString() },
    });
    expect(
      await prisma.user.findUniqueOrThrow({ where: { id: target.user.id } }),
    ).toEqual(before);
    expect(await isRevoked(target.cookie)).toBe(false);
  });

  it('disables another admin while one stays active', async () => {
    const { headers } = await signInAdmin();
    const other = await createUser(prisma, { role: 'ADMIN' });

    await api().post(`/api/users/${other.id}/disable`).set(headers).expect(200);
  });

  // See disableAfterRoleCheck for how the caller gets here.
  it('answers 409 LAST_ADMIN for the last active admin', async () => {
    const caller = await signInAdmin();
    const last = await createUser(prisma, { role: 'ADMIN' });
    await disableAfterRoleCheck(caller.user.id);

    await api()
      .post(`/api/users/${last.id}/disable`)
      .set(caller.headers)
      .expect(409)
      .expect((res) => expect(res.body).toMatchObject({ code: 'LAST_ADMIN' }));
    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: last.id },
    });
    expect(stored.isActive).toBe(true);
  });
});

describe('POST /api/users/:id/enable', () => {
  it('enables the user, who can log in again', async () => {
    const { headers } = await signInAdmin();
    const user = await createUser(prisma, { isActive: false });
    await login(app, user.email).expect(401);

    const res = await api()
      .post(`/api/users/${user.id}/enable`)
      .set(headers)
      .expect(200);

    expect(res.body).toMatchObject({ data: { isActive: true } });
    await login(app, user.email).expect(200);
  });

  it('answers an already active user with 200, changing nothing', async () => {
    const { headers } = await signInAdmin();
    const user = await createUser(prisma);

    const res = await api()
      .post(`/api/users/${user.id}/enable`)
      .set(headers)
      .expect(200);

    expect(res.body).toMatchObject({
      data: { isActive: true, updatedAt: user.updatedAt.toISOString() },
    });
    expect(
      await prisma.user.findUniqueOrThrow({ where: { id: user.id } }),
    ).toEqual(user);
  });
});

describe('POST /api/users/:id/password', () => {
  it('sets the password and revokes the sessions', async () => {
    const { headers } = await signInAdmin();
    const target = await signInUser();

    await api()
      .post(`/api/users/${target.user.id}/password`)
      .set(headers)
      .send({ password: NEW_PASSWORD })
      .expect(204);

    expect(await isRevoked(target.cookie)).toBe(true);
    await refresh(app, target.cookie).expect(401);
    await login(app, target.user.email).expect(401);
    await api()
      .post('/api/auth/login')
      .send({ email: target.user.email, password: NEW_PASSWORD })
      .expect(200);
  });

  it.each([
    ['their id', (id: string) => id],
    ['their id in uppercase', (id: string) => id.toUpperCase()],
  ])(
    'answers 403 CANNOT_SET_OWN_PASSWORD for the caller by %s, changing nothing',
    async (_, spell) => {
      const { headers, user, cookie } = await signInAdmin();

      await api()
        .post(`/api/users/${spell(user.id)}/password`)
        .set(headers)
        .send({ password: NEW_PASSWORD })
        .expect(403)
        .expect({
          statusCode: 403,
          code: 'CANNOT_SET_OWN_PASSWORD',
          message: 'Change your own password from your account page',
        });

      expect(await isRevoked(cookie)).toBe(false);
      await login(app, user.email).expect(200);
    },
  );

  it.each([
    ['a short password', { password: 'x'.repeat(7) }],
    ['an unknown field', { password: NEW_PASSWORD, revoke: false }],
  ])('answers 400 for %s', async (_, body) => {
    const { headers } = await signInAdmin();
    const user = await createUser(prisma);

    await api()
      .post(`/api/users/${user.id}/password`)
      .set(headers)
      .send(body)
      .expect(400);
  });
});

describe('PATCH /api/users/me', () => {
  it('updates the caller name, for a USER', async () => {
    const { headers, user } = await signInUser();

    const res = await api()
      .patch('/api/users/me')
      .set(headers)
      .send({ name: '  Me Myself ' })
      .expect(200);

    expect(res.body).toMatchObject({
      data: { id: user.id, name: 'Me Myself' },
    });
    expectNoSecrets(res);
  });

  // Matched before /users/:id, so an admin reaches it too.
  it('works for an ADMIN', async () => {
    const { headers, user } = await signInAdmin();

    await api()
      .patch('/api/users/me')
      .set(headers)
      .send({ name: 'Admin Me' })
      .expect(200)
      .expect((res) =>
        expect(res.body).toMatchObject({ data: { id: user.id } }),
      );
  });

  // Rejected rather than stripped: a client sending a role here should
  // learn it is not allowed, not see a 200 that changed nothing.
  it.each([
    ['role', { name: 'Me', role: 'ADMIN' }],
    ['email', { name: 'Me', email: 'other@example.com' }],
  ])('answers 400 for a %s and changes nothing', async (_, body) => {
    const { headers, user } = await signInUser();

    await api().patch('/api/users/me').set(headers).send(body).expect(400);

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
    });
    expect(stored).toMatchObject({
      role: 'USER',
      email: user.email,
      name: user.name,
    });
  });

  it('answers 400 for a blank name', async () => {
    const { headers } = await signInUser();
    await api()
      .patch('/api/users/me')
      .set(headers)
      .send({ name: '   ' })
      .expect(400);
  });

  it('answers 401 without a token', async () => {
    await api().patch('/api/users/me').send({ name: 'Me' }).expect(401);
  });
});

describe('POST /api/auth/password', () => {
  it('changes the password, keeps this session and revokes the others', async () => {
    const current = await signInUser();
    const other = await loginCookie(app, current.user.email);

    await api()
      .post('/api/auth/password')
      .set(current.headers)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(204);

    expect(await isRevoked(other.cookie)).toBe(true);
    await refresh(app, other.cookie).expect(401);
    expect(await isRevoked(current.cookie)).toBe(false);
    await refresh(app, current.cookie).expect(200);

    await login(app, current.user.email).expect(401);
    await api()
      .post('/api/auth/login')
      .send({ email: current.user.email, password: NEW_PASSWORD })
      .expect(200);
  });

  it('answers a wrong current password with a field error', async () => {
    const { headers, cookie } = await signInUser();

    await api()
      .post('/api/auth/password')
      .set(headers)
      .send({ currentPassword: 'not the password', newPassword: NEW_PASSWORD })
      .expect(400)
      .expect({
        statusCode: 400,
        code: 'INVALID_CURRENT_PASSWORD',
        message: 'Current password is incorrect',
        errors: [
          {
            path: 'currentPassword',
            message: 'Current password is incorrect',
            code: 'INVALID_CURRENT_PASSWORD',
          },
        ],
      });
    expect(await isRevoked(cookie)).toBe(false);
  });

  it.each([
    [
      'a short new password',
      { currentPassword: PASSWORD, newPassword: 'short' },
    ],
    [
      'an unknown field',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, userId: 'x' },
    ],
  ])('answers 400 for %s', async (_, body) => {
    const { headers } = await signInUser();
    await api().post('/api/auth/password').set(headers).send(body).expect(400);
  });

  // Both users come from the same IP, so a limit keyed on the IP would
  // block the second one too.
  it('limits attempts per user, leaving other users alone', async () => {
    const target = await signInUser();
    const colleague = await signInUser();
    const wrong = { currentPassword: 'wrong', newPassword: NEW_PASSWORD };

    for (let i = 0; i < 5; i++) {
      await api()
        .post('/api/auth/password')
        .set(target.headers)
        .send(wrong)
        .expect(400);
    }
    const blocked = await api()
      .post('/api/auth/password')
      .set(target.headers)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(429);
    expect(blocked.body).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    await api()
      .post('/api/auth/password')
      .set(colleague.headers)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(204);
  });

  it('answers 401 without a token', async () => {
    await api()
      .post('/api/auth/password')
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD })
      .expect(401);
  });
});
