-- Cupom válido em qualquer compra (remove a trava de 1 cupom por usuário) + validade opcional.
drop index if exists public.orders_coupon_once;
alter table public.coupons add column if not exists expires_at timestamptz;
