-- Pesos y medidas estimados de los productos, para cotizar el envío con Correo Argentino.
-- Solo completa los productos que todavía no tienen peso cargado: no pisa lo que se cargó a mano en el admin.
-- Son estimaciones (1 L de líquido ≈ 1 kg más el envase); se corrigen en el admin, en cada producto.
-- Medidas en cm del producto con su caja/envase: largo x ancho x alto.

-- Bidones de 4 L: 4,6 kg, 32 x 20 x 15
update public.products set weight_g = 4600, length_cm = 32, width_cm = 20, height_cm = 15
where weight_g is null and (name ilike '%4l%' or name ilike '%4 l%');

-- Spray Mop (caja larga): 2 kg, 60 x 18 x 10
update public.products set weight_g = 2000, length_cm = 60, width_cm = 18, height_cm = 10
where weight_g is null and name ilike 'spray mop%';

-- Mopa de repuesto: 0,3 kg, 25 x 15 x 5
update public.products set weight_g = 300, length_cm = 25, width_cm = 15, height_cm = 5
where weight_g is null and name ilike 'mopa%';

-- El resto (botellas, sprays y cartuchos de 1 L): 1,2 kg, 26 x 10 x 10
update public.products set weight_g = 1200, length_cm = 26, width_cm = 10, height_cm = 10
where weight_g is null;

-- Para revisar cómo quedó
select name, weight_g, length_cm, width_cm, height_cm from public.products order by name;
