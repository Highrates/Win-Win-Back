-- Non-unique lookup index; partial unique isDefault remains PricingProfile_market_incoterm_default_idx.
CREATE INDEX IF NOT EXISTS "PricingProfile_market_incoterm_idx" ON "PricingProfile"("market", "incoterm");
