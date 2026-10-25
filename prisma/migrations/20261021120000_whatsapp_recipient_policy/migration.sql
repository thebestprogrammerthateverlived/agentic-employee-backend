-- Durable permission is sender/recipient scoped. Existing recipients start with
-- no opt-in; no historical conversations or notification preferences grant it.
CREATE TABLE "WhatsappRecipientState" (
    "phoneNumberId" TEXT NOT NULL,
    "recipientPhone" TEXT NOT NULL,
    "lastInboundAt" TIMESTAMP(3),
    "optedOutAt" TIMESTAMP(3),
    "optedInAt" TIMESTAMP(3),
    "subscriptionChangedAt" TIMESTAMP(3),
    CONSTRAINT "WhatsappRecipientState_pkey" PRIMARY KEY ("phoneNumberId", "recipientPhone")
);

-- New businesses default to email notifications. Existing preferences are not
-- rewritten; all WhatsApp sends still have to pass durable recipient policy.
ALTER TABLE "Business" ALTER COLUMN "notificationPrefs" SET DEFAULT '{"ORDER_PAID":["EMAIL"],"LOW_STOCK":["EMAIL"],"OUT_OF_STOCK":["EMAIL"],"SUPPORT_ESCALATION":["EMAIL"],"HUMAN_TAKEOVER_REQUESTED":["EMAIL"],"REFUND_ESCALATED":["EMAIL"],"SHIPMENT_DELIVERED":["EMAIL"],"RESUME_AGENT_PROMPT":["EMAIL"],"REFUND_EXECUTED":["EMAIL"]}';
