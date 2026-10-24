import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { EncryptionService } from '../common/services/encryption.service';
import { PrismaService } from '../common/services/prisma.service';
import { EmbeddedSignupController } from './embedded-signup.controller';
import { FacebookConnectController } from './facebook-connect.controller';
import { MetaGraphService } from './meta-graph.service';
import { OnboardingService } from './onboarding.service';

const launch = 'b626ad52-e3fa-4cec-b55c-4551208dd266';
const secret = 'mobile-facebook-http-test-secret';

describe('Mobile Facebook HTTP boundaries', () => {
  let app: NestFastifyApplication;
  let token: string;
  const completion = jest.fn().mockResolvedValue(undefined);
  const exchange = jest.fn().mockResolvedValue({ accessToken: 'private-token' });

  beforeAll(async () => {
    const prisma = {
      user: { findUnique: jest.fn(async () => null) },
      business: { findUnique: jest.fn(async () => ({ id: 'tenant-1', tokenVersion: 0, ownerEmail: 'test@example.com', ownerWhatsappVerified: true })) },
      onboardingAttempt: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async () => ({ id: 'saved-attempt' })),
        updateMany: jest.fn(async () => ({ count: 0 })),
      },
    };
    const db = { ...prisma, $transaction: async (action: (tx: typeof prisma) => Promise<unknown>) => action(prisma) };
    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' }), JwtModule.register({})],
      controllers: [FacebookConnectController, EmbeddedSignupController],
      providers: [
        JwtStrategy,
        { provide: ConfigService, useValue: { get: () => secret } },
        { provide: PrismaService, useValue: db },
        { provide: EncryptionService, useValue: { encrypt: () => 'encrypted-token' } },
        { provide: MetaGraphService, useValue: { exchangeCodeForToken: exchange } },
        { provide: OnboardingService, useValue: {
          withActivationLock: async (_tenant: string, action: () => Promise<unknown>) => action(),
          enforceOnboardingCap: async () => undefined,
          recordFacebookCompletion: completion,
        } },
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: false } }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    token = await moduleRef.get(JwtService).signAsync({ sub: 'tenant-1', ver: 0 }, { secret, expiresIn: '5m' });
  });
  afterAll(async () => app?.close());
  beforeEach(() => { exchange.mockClear(); completion.mockClear(); });

  const request = (url: string, payload: object, authenticated = true) => app.inject({
    method: 'POST', url, payload,
    headers: authenticated ? { authorization: `Bearer ${token}` } : {},
  });

  it.each(['/whatsapp/facebook-connect/authorize', '/whatsapp/embedded-signup/step'])('requires a JWT on %s', async url => {
    expect((await request(url, {}, false)).statusCode).toBe(401);
    expect(exchange).not.toHaveBeenCalled();
    expect(completion).not.toHaveBeenCalled();
  });

  it.each([
    { code: 'authorization-code' },
    { code: '', clientSessionId: launch },
    { code: 'authorization-code', clientSessionId: 'not-a-uuid' },
    { code: 'authorization-code', clientSessionId: launch, businessId: 'another-tenant' },
  ])('rejects malformed authorization before code exchange', async payload => {
    expect((await request('/whatsapp/facebook-connect/authorize', payload)).statusCode).toBe(400);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('returns only durable attempt identity for valid authorization', async () => {
    const response = await request('/whatsapp/facebook-connect/authorize', { code: 'authorization-code', clientSessionId: launch });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ attemptId: 'saved-attempt' });
  });

  it.each([
    { attemptId: 'saved-attempt', clientSessionId: launch },
    { attemptId: 'saved-attempt', sessionData: { event: 'FINISH', wabaId: '11111' } },
    { attemptId: 'saved-attempt', clientSessionId: launch, sessionData: { event: 'CANCEL', wabaId: '11111' } },
    { attemptId: 'saved-attempt', clientSessionId: launch, sessionData: { event: 'FINISH', wabaId: '11111', phoneNumberId: {} } },
    { attemptId: 'saved-attempt', clientSessionId: launch, sessionData: { event: 'FINISH', wabaId: '11111', accessToken: 'forbidden' } },
  ])('rejects incomplete or unsafe completion shapes', async payload => {
    expect((await request('/whatsapp/embedded-signup/step', payload)).statusCode).toBe(400);
    expect(completion).not.toHaveBeenCalled();
  });

  it('binds valid WABA-only completion to the JWT tenant', async () => {
    const payload = { attemptId: 'saved-attempt', clientSessionId: launch, sessionData: { event: 'FINISH_ONLY_WABA', wabaId: '11111' } };
    expect((await request('/whatsapp/embedded-signup/step', payload)).statusCode).toBe(204);
    expect(completion).toHaveBeenCalledWith('tenant-1', expect.objectContaining(payload));
  });
});
