import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';

import { BULLMQ_CONNECTION } from '../../queue/constants';

export const SHIPMENT_DELIVERED_QUEUE_NAME = 'shipment.delivered';

export interface ShipmentDeliveredPayload {
  shipmentId: string;
}

@Injectable()
export class ShipmentDeliveredQueue implements OnModuleDestroy {
  private readonly queue: Queue<ShipmentDeliveredPayload>;

  constructor(@Inject(BULLMQ_CONNECTION) connection: Redis) {
    this.queue = new Queue(SHIPMENT_DELIVERED_QUEUE_NAME, { connection });
  }

  async enqueue(payload: ShipmentDeliveredPayload): Promise<void> {
    await this.queue.add('shipment.delivered', payload, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
