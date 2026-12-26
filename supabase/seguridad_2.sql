-- Seguridad, parte 2. Correr DESPUÉS de publicar las funciones nuevas create-order y create-mp-preference.
-- (Si se corre antes, no se pueden hacer compras hasta publicarlas.)
-- Los pedidos los crea solo el servidor. Antes, una persona con cuenta podía crear uno a mano con el total
-- que quisiera o ya marcado como pagado. El administrador sigue pudiendo verlos, editarlos y eliminarlos.
begin;
drop policy if exists "Los usuarios crean sus propios pedidos" on public.orders;
drop policy if exists "Los usuarios crean items en sus propios pedidos" on public.order_items;
revoke insert on public.orders, public.order_items from anon, authenticated;
commit;

select tablename, policyname, cmd from pg_policies
where schemaname = 'public' and tablename in ('orders', 'order_items') order by 1, 3;
