-- Diagnóstico de seguridad: SOLO LEE, no cambia nada. No muestra claves ni datos de clientes (solo reglas y cantidades).
-- Correr en el SQL Editor de Supabase. Devuelve una sola celda con todo: copiarla entera.
select jsonb_build_object(
  'tablas', (
    select jsonb_agg(jsonb_build_object(
      't', c.relname, 'tipo', c.relkind, 'rls', c.relrowsecurity, 'opciones', c.reloptions,
      'permisos', (
        select jsonb_object_agg(r.rol, (
          select string_agg(p, ',') from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p
          where has_table_privilege(r.rol, c.oid, p)))
        from (values ('anon'), ('authenticated'), ('service_role')) r(rol))
    ) order by c.relname)
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v','m','p')),
  'reglas', (
    select jsonb_agg(jsonb_build_array(schemaname || '.' || tablename, policyname, permissive, cmd, roles::text, qual, with_check) order by schemaname, tablename, policyname)
    from pg_policies where schemaname in ('public', 'storage')),
  'columnas', (
    select jsonb_object_agg(t, cols) from (
      select table_name t, string_agg(column_name || ':' || data_type, ', ' order by ordinal_position) cols
      from information_schema.columns
      where table_schema = 'public' and table_name in ('profiles','orders','order_items','newsletter_subscribers','newsletter_sends','coupons','products')
      group by table_name) x),
  'columnas_editables_profiles', (
    select string_agg(column_name, ',') from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles'
      and has_column_privilege('authenticated', 'public.profiles', column_name, 'UPDATE')),
  'funciones', (
    select jsonb_agg(jsonb_build_object(
      'f', p.proname, 'args', pg_get_function_identity_arguments(p.oid), 'definer', p.prosecdef, 'config', p.proconfig,
      'anon', has_function_privilege('anon', p.oid, 'EXECUTE'), 'auth', has_function_privilege('authenticated', p.oid, 'EXECUTE'),
      -- El cuerpo, con cualquier cadena larga tapada por si alguna tuviera una clave adentro
      'cuerpo', case when p.proname like 'lad\_%' then null else left(regexp_replace(p.prosrc, '[A-Za-z0-9_\-\.]{30,}', '[tapado]', 'g'), 900) end))
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')),
  'triggers', (  -- solo nombres: la definición de los webhooks tiene una clave adentro
    select jsonb_agg(jsonb_build_array(n.nspname || '.' || c.relname, t.tgname, p.proname))
    from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace join pg_proc p on p.oid = t.tgfoid
    where not t.tgisinternal and (n.nspname = 'public' or (n.nspname = 'auth' and c.relname = 'users'))),
  'restricciones', (
    select jsonb_agg(jsonb_build_array(conrelid::regclass::text, conname, pg_get_constraintdef(oid)))
    from pg_constraint where connamespace = 'public'::regnamespace and contype in ('c','f','u')),
  'buckets', (select jsonb_agg(jsonb_build_array(id, public, file_size_limit, allowed_mime_types)) from storage.buckets),
  'tiempo_real', (select jsonb_agg(tablename) from pg_publication_tables where pubname = 'supabase_realtime'),
  'cantidades', jsonb_build_object(
    'administradores', (select count(*) from public.profiles where role = 'admin'),
    'suscriptores_con_codigo', (select count(*) from public.newsletter_subscribers where email ~ '[<>]'),
    'pedidos_con_codigo', (select count(*) from public.orders where concat(nombre, apellido, email, direccion, depto, localidad, notas) ~ '[<>]'),
    'pedidos_total_no_coincide', (select count(*) from public.orders where abs(total - (subtotal + coalesce(shipping_cost, 0) - coalesce(discount, 0))) > 1),
    'pedidos_subtotal_no_coincide', (
      select count(*) from public.orders o
      where abs(o.subtotal - coalesce((select sum(i.qty * i.unit_price) from public.order_items i where i.order_id = o.id), 0)) > 1))
)::text as copiar_esto;
