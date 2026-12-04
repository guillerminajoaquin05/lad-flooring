-- Marca de cuándo se creó el envío del pedido en MiCorreo (botón "Crear envío en Correo" del admin).
-- La completa la función create-correo-shipment; sirve para mostrar en el admin que ya está creado.
alter table public.orders add column if not exists correo_imported_at timestamptz;
