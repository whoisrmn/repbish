-- Verify.MN QPay checkout: the invoice, its QR image and bank-app links are kept on the order so the
-- order page can show them again; sms_sent records which order messages already went out.
ALTER TABLE orders ADD COLUMN qpay_invoice TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN qpay_qr TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN qpay_links TEXT;
--> statement-breakpoint
ALTER TABLE orders ADD COLUMN sms_sent TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE UNIQUE INDEX orders_qpay_invoice ON orders(qpay_invoice);
