-- COSTU-29/36: the explicit Omni edit endpoint, with supplier-estimate terms.
-- Customer rate cards remain draft; acceptance rows remain admin-only.
update public.model_catalog
set modes = case when 'edit' = any(modes) then modes else array_append(modes, 'edit') end,
    capabilities = capabilities || '{"videoEdit":true,"editMaxSourceSeconds":10,"editFormat":"mp4","editPricingVersion":"2026-09-29.omni-guide"}'::jsonb,
    pricing = pricing || '{"estimate":true,"note":"Omni rates depend on mode, output tier and source/reference ingestion. See the dated atlas_prices snapshot; the model-list base price is not an edit quote."}'::jsonb
where id = 'atlas-omni1.1-flash';
