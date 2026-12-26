-- Seguridad, parte 1. Correr en el SQL Editor de Supabase ANTES de publicar las funciones nuevas.
-- No borra datos. Se puede correr más de una vez.
begin;

-- 1) PERFILES: cada persona puede cambiar solo su nombre, apellido, teléfono y newsletter.
--    Antes podía cambiar cualquier columna de su perfil, incluido "role", y hacerse administradora.
--    El rol se cambia únicamente desde el panel de Supabase. El perfil lo crea handle_new_user al registrarse.
revoke insert, update on public.profiles from anon, authenticated;
grant update (nombre, apellido, telefono, newsletter) on public.profiles to authenticated;
drop policy if exists "Los usuarios crean su propio perfil" on public.profiles;
drop policy if exists "Los usuarios editan su propio perfil" on public.profiles;
create policy "Los usuarios editan su propio perfil" on public.profiles
  for update to authenticated using (auth.uid() = id) with check (auth.uid() = id);

-- 2) PEDIDOS: permisos para que los cree el servidor (la parte 2 se los saca a los usuarios).
grant select, insert, update, delete on public.orders, public.order_items to service_role;
grant usage on all sequences in schema public to service_role;

-- 3) Permisos que la web no usa: vaciar tablas (truncate) y afines.
revoke truncate, references, trigger on all tables in schema public from anon, authenticated;
alter default privileges in schema public revoke truncate, references, trigger on tables from anon, authenticated;

-- 4) Tablas viejas que la web ya no usa (cupones y el formulario anterior de cotización): quedan los datos, sin acceso.
revoke all on public.coupons, public.quote_requests from anon, authenticated;

-- 5) Los datos para transferir se ven solo con la sesión iniciada (el checkout ya la pide). Los de envío siguen públicos.
drop policy if exists "site_settings: public read" on public.site_settings;
create policy "site_settings: public read" on public.site_settings
  for select using (key = 'envios' or auth.uid() is not null);

-- 6) LÍMITE DE USO: cuenta los intentos por clave (cuenta, IP o email, guardados como huella) en una ventana de tiempo.
create table if not exists public.rate_limits (
  bucket text not null,
  key_hash text not null,
  created_at timestamptz not null default now()
);
create index if not exists rate_limits_lookup on public.rate_limits (bucket, key_hash, created_at);
create index if not exists rate_limits_created on public.rate_limits (created_at);
alter table public.rate_limits enable row level security;  -- sin reglas: nadie la lee ni la escribe directamente
revoke all on public.rate_limits from anon, authenticated;

create or replace function public.lad_rate_limit(p_bucket text, p_key text, p_max int, p_seconds int)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hash text := md5(p_bucket || ':' || coalesce(p_key, ''));
begin
  perform pg_advisory_xact_lock(hashtext(v_hash));
  delete from public.rate_limits where created_at < now() - interval '1 day';
  if (select count(*) from public.rate_limits
      where bucket = p_bucket and key_hash = v_hash
        and created_at > now() - make_interval(secs => p_seconds)) >= p_max then
    return false;
  end if;
  insert into public.rate_limits (bucket, key_hash) values (p_bucket, v_hash);
  return true;
end;
$$;
revoke all on function public.lad_rate_limit(text, text, int, int) from public, anon, authenticated;
grant execute on function public.lad_rate_limit(text, text, int, int) to service_role;

-- 7) FORMULARIOS PÚBLICOS (cotización, arrepentimiento, newsletter): límite por hora, por conexión, por email y en total.
create or replace function public.lad_limit_public_forms()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_headers json := nullif(current_setting('request.headers', true), '')::json;
  v_ip text;
  v_ok boolean;
begin
  if v_headers is null then return new; end if;  -- no viene de la web (alta de cuenta, SQL Editor)
  v_ip := coalesce(v_headers ->> 'cf-connecting-ip', split_part(v_headers ->> 'x-forwarded-for', ',', 1), '');
  v_ok := public.lad_rate_limit(tg_table_name || ':ip', v_ip, 10, 3600)
      and public.lad_rate_limit(tg_table_name || ':email', lower(new.email), 3, 3600)
      and public.lad_rate_limit(tg_table_name || ':total', 'todos', 40, 3600);
  if not v_ok then
    raise exception 'Demasiados envíos seguidos. Probá de nuevo más tarde.';
  end if;
  return new;
end;
$$;
revoke all on function public.lad_limit_public_forms() from public, anon, authenticated;

drop trigger if exists lad_limit_cotizaciones on public.cotizaciones;
create trigger lad_limit_cotizaciones before insert on public.cotizaciones
  for each row execute function public.lad_limit_public_forms();
drop trigger if exists lad_limit_arrepentimientos on public.arrepentimientos;
create trigger lad_limit_arrepentimientos before insert on public.arrepentimientos
  for each row execute function public.lad_limit_public_forms();
drop trigger if exists lad_limit_newsletter on public.newsletter_subscribers;
create trigger lad_limit_newsletter before insert on public.newsletter_subscribers
  for each row execute function public.lad_limit_public_forms();

-- 8) Largo y formato de lo que llega de esos formularios (not valid: no revisa lo que ya estaba guardado)
alter table public.newsletter_subscribers drop constraint if exists newsletter_email_ok;
alter table public.newsletter_subscribers add constraint newsletter_email_ok
  check (length(email) <= 254 and email ~ '^[^[:space:]@<>"]+@[^[:space:]@<>"]+\.[^[:space:]@<>"]+$') not valid;

alter table public.cotizaciones drop constraint if exists cotizaciones_datos_ok;
alter table public.cotizaciones add constraint cotizaciones_datos_ok check (
  length(nombre) <= 100 and length(apellido) <= 100 and length(telefono) <= 60
  and length(email) <= 254 and email ~ '^[^[:space:]@<>"]+@[^[:space:]@<>"]+\.[^[:space:]@<>"]+$'
  and length(localidad) <= 120 and length(provincia) <= 80 and length(etapa) <= 60
  and superficie > 0 and superficie <= 1000000
  and coalesce(length(comentarios), 0) <= 5000
  and length(array_to_string(modulos, ',')) <= 1000
  and cardinality(files) <= 10 and length(array_to_string(files, ',')) <= 3000
) not valid;

alter table public.arrepentimientos drop constraint if exists arrepentimientos_datos_ok;
alter table public.arrepentimientos add constraint arrepentimientos_datos_ok check (
  length(nombre) <= 160 and length(email) <= 254 and email ~ '^[^[:space:]@<>"]+@[^[:space:]@<>"]+\.[^[:space:]@<>"]+$'
  and coalesce(length(telefono), 0) <= 60 and coalesce(length(pedido), 0) <= 60
  and coalesce(length(productos), 0) <= 3000 and coalesce(length(motivo), 0) <= 5000
) not valid;

-- Una cotización solo puede apuntar a sus propios archivos
drop policy if exists "cotizaciones: public insert" on public.cotizaciones;
create policy "cotizaciones: public insert" on public.cotizaciones
  for insert to anon, authenticated
  with check (status = 'nuevo' and notified_at is null
    and not exists (select 1 from unnest(files) f where f not like id::text || '/%'));

-- 9) ARCHIVOS. Adjuntos de cotizaciones: carpeta propia, hasta 10 por cotización y 100 por hora en total.
create or replace function public.lad_can_upload_quote(p_name text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select p_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9]{1,2}-[A-Za-z0-9._-]{1,220}$'
    and (select count(*) from storage.objects
         where bucket_id = 'quote-files' and name like split_part(p_name, '/', 1) || '/%') < 10
    and (select count(*) from storage.objects
         where bucket_id = 'quote-files' and created_at > now() - interval '1 hour') < 100;
$$;
revoke all on function public.lad_can_upload_quote(text) from public;
grant execute on function public.lad_can_upload_quote(text) to anon, authenticated;

drop policy if exists "quote-files: public upload" on storage.objects;
create policy "quote-files: public upload" on storage.objects
  for insert to anon, authenticated
  with check (bucket_id = 'quote-files' and public.lad_can_upload_quote(name));

-- Fotos y videos de la web: solo esos tipos y hasta 50 MB (antes aceptaba cualquier archivo)
update storage.buckets
set file_size_limit = 52428800,
    allowed_mime_types = array['image/jpeg','image/png','image/webp','image/gif','image/avif','video/mp4','video/webm','video/quicktime']
where id in ('product-images', 'service-images');

-- Las fotos se siguen viendo por su dirección; lo que deja de ser público es pedir la lista completa de archivos
drop policy if exists "Cualquiera puede ver las imágenes de productos" on storage.objects;
drop policy if exists "Admins ven la lista de imágenes" on storage.objects;
create policy "Admins ven la lista de imágenes" on storage.objects
  for select using (bucket_id = 'product-images' and public.lad_is_admin());

commit;

-- Quiénes son administradores hoy. Si hay alguien que no reconocés, avisá.
select u.email as administrador, u.created_at as cuenta_creada, u.last_sign_in_at as ultimo_ingreso
from public.profiles p join auth.users u on u.id = p.id where p.role = 'admin' order by u.created_at;
