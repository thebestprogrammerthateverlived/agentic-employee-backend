import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { EncryptionService } from '../../common/services/encryption.service';
import { PrismaService } from '../../common/services/prisma.service';
import { RedisService } from '../../common/services/redis.service';
import { MetaGraphService, MetaTemplate } from '../meta-graph.service';
import { CreateTemplateDto } from './dto/create-template.dto';

const LIST_CACHE_TTL_SECONDS = 60;

@Injectable()
export class TemplatesService {
  private readonly logger = new Logger(TemplatesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly encryption: EncryptionService,
    private readonly meta: MetaGraphService,
  ) {}

  private listCacheKey(businessId: string): string {
    return `whatsapp:templates:list:${businessId}`;
  }

  /** Bust the cached template list for a tenant (called on webhook event). */
  async invalidateListCache(businessId: string): Promise<void> {
    await this.redis.del(this.listCacheKey(businessId));
  }

  /** Resolve { wabaId, accessToken } for a tenant or throw NotFound. */
  private async resolveMetaContext(
    businessId: string,
  ): Promise<{ wabaId: string; accessToken: string }> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { whatsappWabaId: true, whatsappTokenEnc: true },
    });
    if (!biz?.whatsappWabaId || !biz.whatsappTokenEnc) {
      throw new NotFoundException(
        'WhatsApp not connected — finish Embedded Signup to manage templates.',
      );
    }
    return {
      wabaId: biz.whatsappWabaId,
      accessToken: this.encryption.decrypt(biz.whatsappTokenEnc),
    };
  }

  async listTemplates(businessId: string): Promise<{
    cached: boolean;
    data: MetaTemplate[];
  }> {
    const cached = await this.redis.get(this.listCacheKey(businessId));
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as MetaTemplate[];
        return { cached: true, data: parsed };
      } catch {
        // corrupt cache entry — drop and refetch
        await this.invalidateListCache(businessId);
      }
    }

    const ctx = await this.resolveMetaContext(businessId);
    const res = await this.meta.listMessageTemplates(ctx);
    const data = res.data ?? [];
    await this.redis.setex(
      this.listCacheKey(businessId),
      LIST_CACHE_TTL_SECONDS,
      JSON.stringify(data),
    );
    return { cached: false, data };
  }

  async createTemplate(
    businessId: string,
    dto: CreateTemplateDto,
  ): Promise<{ id: string; status: string; category?: string }> {
    // Belt-and-braces: must have exactly one BODY (Meta requirement). The DTO
    // validates shape but not semantics.
    const bodyComponents = dto.components.filter((c) => c.type === 'BODY');
    if (bodyComponents.length !== 1) {
      throw new BadRequestException('Template must include exactly one BODY component');
    }

    const ctx = await this.resolveMetaContext(businessId);
    try {
      const res = await this.meta.createMessageTemplate(ctx, {
        name: dto.name,
        category: dto.category,
        language: dto.language,
        components: dto.components.map((c) => ({
          type: c.type,
          ...(c.format ? { format: c.format } : {}),
          ...(c.text ? { text: c.text } : {}),
          ...(c.example ? { example: c.example } : {}),
          ...(c.buttons ? { buttons: c.buttons } : {}),
        })),
      });
      // Invalidate the list cache so the new PENDING template shows up.
      await this.invalidateListCache(businessId);
      return res;
    } catch (err) {
      this.logger.error(
        `Template create failed for business=${businessId} name=${dto.name}: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
      throw err;
    }
  }

  async deleteTemplate(
    businessId: string,
    name: string,
  ): Promise<{ success: boolean }> {
    const ctx = await this.resolveMetaContext(businessId);
    const res = await this.meta.deleteMessageTemplate(ctx, name);
    await this.invalidateListCache(businessId);
    return res;
  }
}
