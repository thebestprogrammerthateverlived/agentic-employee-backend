import {
  Injectable,
  Logger,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { EnvConfig } from '../common/config/env.config';
import { PrismaService } from '../common/services/prisma.service';

const FLW_BASE_URL = 'https://api.flutterwave.com/v3';
const REQUEST_TIMEOUT_MS = 30_000;

interface FlutterwaveBvnConsentResponse {
  status: string;
  message: string;
  data: {
    reference: string;
    redirect: string;
  };
}

interface FlutterwaveBvnVerificationResponse {
  status: string;
  message: string;
  data: {
    bvn: string;
    first_name: string;
    last_name: string;
    date_of_birth: string;
    phone_number: string;
    email?: string;
    gender?: string;
    [key: string]: unknown;
  };
}

/**
 * KYC service for BVN verification through Flutterwave's consent-based API.
 * BVN verification is required before: withdrawals, card capture, and enabling paid services.
 *
 * Flow:
 * 1. POST to Flutterwave consent endpoint with { bvn, firstname, lastname, redirect_url }
 * 2. Response contains a `redirect` URL + `reference`
 * 3. Customer is redirected to NIBSS-hosted portal where they enter OTP and consent
 * 4. After consent, customer is redirected back to `redirect_url`
 * 5. Backend retrieves the BVN data using the `reference` from step 2
 *
 * Testing: sandbox BVN + mock OTP `111111`
 */
@Injectable()
export class KycService {
  private readonly logger = new Logger(KycService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  private get isMock(): boolean {
    const env = this.config.get('NODE_ENV', { infer: true });
    const key = this.config.get('FLUTTERWAVE_SECRET_KEY', { infer: true });
    return !key && env !== 'production';
  }

  private secretKey(): string {
    const key = this.config.get('FLUTTERWAVE_SECRET_KEY', { infer: true });
    if (!key) {
      throw new ServiceUnavailableException(
        'Flutterwave is not configured. Set FLUTTERWAVE_SECRET_KEY.',
      );
    }
    return key;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${FLW_BASE_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.secretKey()}`,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network error';
      this.logger.error(`Flutterwave ${method} ${path} transport failure: ${msg}`);
      throw new ServiceUnavailableException('KYC provider is unreachable.');
    }

    const json = (await res.json().catch(() => ({}))) as {
      status?: string;
      message?: string;
      data?: unknown;
    };

    if (!res.ok || json?.status === 'error') {
      const msg =
        json?.message ?? `Flutterwave ${method} ${path} failed (${res.status})`;
      this.logger.error(`Flutterwave KYC API error: ${msg}`);
      throw new ServiceUnavailableException(`KYC provider error: ${msg}`);
    }

    return json as T;
  }

  /**
   * Initiate BVN consent flow.
   * Returns { consentUrl, attemptId } where consentUrl is the NIBSS portal to redirect the customer to.
   */
  async initiateConsent(
    businessId: string,
    bvn: string,
  ): Promise<{ consentUrl: string; attemptId: string }> {
    // Validate BVN is 11 digits
    if (!/^\d{11}$/.test(bvn)) {
      throw new BadRequestException('BVN must be exactly 11 digits');
    }

    // Load business
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        ownerEmail: true,
        businessName: true,
        bvnVerified: true,
      },
    });

    if (!business) {
      throw new NotFoundException('Business not found');
    }

    // Check if already verified
    if (business.bvnVerified) {
      throw new BadRequestException(
        'BVN is already verified for this account',
      );
    }

    // Mock mode: return a fake consent URL so the flow can be tested locally
    if (this.isMock) {
      const mockRef = `mock_ref_${Date.now()}`;
      const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
      const mockConsentUrl = `${frontendUrl}/kyc?ref=${mockRef}&mock=true`;

      const attempt = await this.prisma.kycVerificationAttempt.create({
        data: {
          businessId,
          bvn,
          consentUrl: mockConsentUrl,
          consentRef: mockRef,
          consentStatus: 'PENDING',
        },
      });

      this.logger.warn(`[MOCK] BVN consent initiated → ${mockConsentUrl}`);

      return {
        consentUrl: mockConsentUrl,
        attemptId: attempt.id,
      };
    }

    // Real Flutterwave consent initiation
    const frontendUrl = this.config.get('FRONTEND_URL', { infer: true });
    const redirectUrl = `${frontendUrl}/kyc/callback`;

    const response = await this.request<FlutterwaveBvnConsentResponse>(
      'POST',
      '/bvn/verifications',
      {
        bvn,
        firstname: business.businessName.split(' ')[0] || business.businessName,
        lastname: business.businessName.split(' ').slice(1).join(' ') || business.businessName,
        redirect_url: redirectUrl,
      },
    );

    // Create KycVerificationAttempt
    const attempt = await this.prisma.kycVerificationAttempt.create({
      data: {
        businessId,
        bvn,
        consentUrl: response.data.redirect,
        consentRef: response.data.reference,
        consentStatus: 'PENDING',
      },
    });

    this.logger.log(
      `BVN consent initiated for business ${businessId}, attempt ${attempt.id}`,
    );

    return {
      consentUrl: response.data.redirect,
      attemptId: attempt.id,
    };
  }

  /**
   * Handle consent callback after customer completes NIBSS portal flow.
   * Retrieves BVN verification result and updates Business with verified data.
   */
  async handleConsentCallback(
    businessId: string,
    consentRef: string,
  ): Promise<{ verified: boolean; firstName?: string; lastName?: string }> {
    // Find attempt by consentRef
    const attempt = await this.prisma.kycVerificationAttempt.findFirst({
      where: { consentRef },
    });

    if (!attempt) {
      throw new NotFoundException('Consent reference not found');
    }

    // Validate it belongs to businessId
    if (attempt.businessId !== businessId) {
      throw new ForbiddenException('This consent reference does not belong to you');
    }

    if (attempt.consentStatus === 'APPROVED') {
      // Already processed
      return {
        verified: true,
        firstName: attempt.verifiedData
          ? (attempt.verifiedData as any).first_name
          : undefined,
        lastName: attempt.verifiedData
          ? (attempt.verifiedData as any).last_name
          : undefined,
      };
    }

    // Mock mode: simulate successful verification
    if (this.isMock) {
      const mockData = {
        first_name: 'Test',
        last_name: 'User',
        date_of_birth: '01-01-1990',
      };

      await this.prisma.business.update({
        where: { id: businessId },
        data: {
          bvnVerified: true,
          bvnVerifiedAt: new Date(),
          bvnFirstName: mockData.first_name,
          bvnLastName: mockData.last_name,
          bvnDateOfBirth: mockData.date_of_birth,
        },
      });

      await this.prisma.kycVerificationAttempt.update({
        where: { id: attempt.id },
        data: {
          consentStatus: 'APPROVED',
          verifiedData: mockData,
          completedAt: new Date(),
          bvn: null, // Clear raw BVN
        },
      });

      this.logger.warn(`[MOCK] BVN verified for business ${businessId}`);

      return {
        verified: true,
        firstName: mockData.first_name,
        lastName: mockData.last_name,
      };
    }

    // Retrieve BVN verification result from Flutterwave
    const response = await this.request<FlutterwaveBvnVerificationResponse>(
      'GET',
      `/bvn/verifications/${consentRef}`,
    );

    if (response.status !== 'success') {
      throw new BadRequestException(
        `BVN verification failed: ${response.message}`,
      );
    }

    const data = response.data;

    // Sanitize data to store (exclude raw BVN)
    const sanitizedData = {
      first_name: data.first_name,
      last_name: data.last_name,
      date_of_birth: data.date_of_birth,
      phone_number: data.phone_number,
      email: data.email,
      gender: data.gender,
    };

    // Update Business with verified BVN data
    await this.prisma.business.update({
      where: { id: businessId },
      data: {
        bvnVerified: true,
        bvnVerifiedAt: new Date(),
        bvnFirstName: data.first_name,
        bvnLastName: data.last_name,
        bvnDateOfBirth: data.date_of_birth,
      },
    });

    // Update attempt
    await this.prisma.kycVerificationAttempt.update({
      where: { id: attempt.id },
      data: {
        consentStatus: 'APPROVED',
        verifiedData: sanitizedData,
        completedAt: new Date(),
        bvn: null, // Clear raw BVN
      },
    });

    this.logger.log(
      `BVN verified for business ${businessId}, attempt ${attempt.id}`,
    );

    return {
      verified: true,
      firstName: data.first_name,
      lastName: data.last_name,
    };
  }

  /**
   * Get KYC status for a business.
   * Returns verification status plus latest attempt if any pending.
   */
  async getStatus(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        bvnVerified: true,
        bvnVerifiedAt: true,
        bvnFirstName: true,
        bvnLastName: true,
        kycTier: true,
      },
    });

    if (!business) {
      throw new NotFoundException('Business not found');
    }

    // Get latest attempt
    const latestAttempt = await this.prisma.kycVerificationAttempt.findFirst({
      where: { businessId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        consentStatus: true,
        createdAt: true,
        completedAt: true,
      },
    });

    return {
      bvnVerified: business.bvnVerified,
      bvnVerifiedAt: business.bvnVerifiedAt,
      bvnFirstName: business.bvnFirstName,
      bvnLastName: business.bvnLastName,
      kycTier: business.kycTier,
      latestAttempt: latestAttempt
        ? {
            id: latestAttempt.id,
            status: latestAttempt.consentStatus,
            createdAt: latestAttempt.createdAt,
            completedAt: latestAttempt.completedAt,
          }
        : null,
    };
  }
}
