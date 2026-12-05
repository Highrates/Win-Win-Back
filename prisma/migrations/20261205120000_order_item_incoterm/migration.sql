-- Условие цены строки заказа: EXW хранит price в ¥, DDP — в ₽.
ALTER TABLE "OrderItem" ADD COLUMN "incoterm" "PricingIncoterm" NOT NULL DEFAULT 'DDP';
