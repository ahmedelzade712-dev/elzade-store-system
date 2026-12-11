-- Retire hooks that write to the removed Agent image index.
DROP TRIGGER IF EXISTS trg_sync_agent_product_variant ON public.product_variants;
DROP TRIGGER IF EXISTS trg_sync_agent_product_metadata ON public.products;
