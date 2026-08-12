-- Website widget (Phase 2) — per-seller embed configuration.
--
-- Hand-written rather than generated: every column is additive with a default,
-- so this is safe to run against a live database with no downtime and no
-- backfill. Existing tenants come out with the widget OFF and no origins
-- allowlisted, which is the intended default.
--
-- widgetEmbedKey is nullable + UNIQUE: it is minted on demand the first time a
-- seller opens the embed page, so the unique index tolerates many NULLs
-- (Postgres does not treat NULLs as equal).

ALTER TABLE "Business" ADD COLUMN "widgetEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Business" ADD COLUMN "widgetEmbedKey" TEXT;
ALTER TABLE "Business" ADD COLUMN "widgetOrigins" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Business" ADD COLUMN "widgetAccentColor" TEXT;
ALTER TABLE "Business" ADD COLUMN "widgetGreeting" TEXT;

CREATE UNIQUE INDEX "Business_widgetEmbedKey_key" ON "Business"("widgetEmbedKey");
