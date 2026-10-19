-- COSTU-29: Atlas joins the BYOK provider allowlist; existing vault semantics retained.

create or replace function public.byok_share_key(p_provider text, p_key text)
returns void
language plpgsql
security definer
set search_path = public, vault, pg_temp
as $$
declare
  v_owner uuid := auth.uid();
  v_existing uuid;
  v_name text;
begin
  if v_owner is null then
    raise exception 'byok_share_key requires a signed-in user';
  end if;
  -- The same list `secrets.rs::allowed_hosts` enforces. A provider the worker
  -- cannot call is a secret nothing will ever read.
  if p_provider not in ('openai', 'anthropic', 'google', 'fal', 'minimax',
                        'elevenlabs', 'fish', 'openrouter', 'replicate',
                        'alibaba', 'atlas') then
    raise exception 'unknown provider %', p_provider;
  end if;
  if coalesce(btrim(p_key), '') = '' then
    raise exception 'that key is empty';
  end if;

  v_name := format('byok:%s:%s', v_owner, p_provider);
  select secret_id into v_existing
    from public.byok_pod_keys where owner_id = v_owner and provider = p_provider;

  if v_existing is not null then
    -- UPDATE the existing vault row rather than creating a second one:
    -- `vault.create_secret` uniques on name, so a re-share would raise, and
    -- orphaning the old row leaves a decryptable copy of a rotated key.
    perform vault.update_secret(v_existing, p_key, v_name, 'Qamba Studio BYOK');
    update public.byok_pod_keys
       set updated_at = now() where owner_id = v_owner and provider = p_provider;
  else
    insert into public.byok_pod_keys (owner_id, provider, secret_id)
    values (v_owner, p_provider,
            vault.create_secret(p_key, v_name, 'Qamba Studio BYOK'));
  end if;
end;
$$;

revoke all on function public.byok_share_key(text, text) from public;
grant execute on function public.byok_share_key(text, text) to authenticated;

-- Supabase's default privileges grant EXECUTE on a new public function to
-- `anon`, and `revoke ... from public` does NOT touch a grant made directly to
-- a role — so a replaced function needs this again. Defence in depth: the
-- `auth.uid()` guard already makes an anonymous call inert.
revoke all on function public.byok_share_key(text, text) from anon;
