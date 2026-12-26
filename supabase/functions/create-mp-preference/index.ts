// Edge Function: create-mp-preference
// Crea el pedido en la base (pendiente) y una preferencia de pago en Mercado Pago.
// Devuelve el link de pago (init_point) al que redirigimos al comprador.
//
// SEGURIDAD: el precio de cada producto y el costo de envío se RECALCULAN acá
// adentro a partir de datos de confianza (la tabla products y la cotización de
// la función quote-shipping). Nunca se usa el price/shippingCost que manda el navegador para
// calcular el total — eso evita que alguien arme el pedido a mano (por consola,
// sin pasar por la tienda) y le pida a Mercado Pago que le cobre lo que quiera.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.121.0';

const MP_ACCESS_TOKEN = Deno.env.get('MP_ACCESS_TOKEN')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

// Solo la web de Lad Flooring puede usar esta función desde un navegador (y la copia local, para probar)
const ALLOWED_ORIGINS = ['https://ladflooring.com', 'https://www.ladflooring.com', 'http://localhost:5500', 'http://127.0.0.1:5500'];
const corsHeaders = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Vary': 'Origin',
};
function siteOrigin(req: Request) {
  const origin = req.headers.get('origin') ?? '';
  return ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
}
function withCors(req: Request, res: Response) {
  res.headers.set('Access-Control-Allow-Origin', siteOrigin(req));
  return res;
}

/* El envío lo calcula la función quote-shipping (Correo Argentino en vivo, o la tarifa fija por zona
   si Correo no está conectado o no responde). Es la misma cuenta que le mostramos al comprador en el
   checkout, y acá se vuelve a pedir del lado del servidor: nunca usamos el costo que manda el navegador. */
async function quoteShipping(items: any[], shippingInfo: any): Promise<{ price: number; label: string } | { error: string }> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/quote-shipping`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: items.map((i: any) => ({ id: i.id, qty: i.qty })),
      postalCode: shippingInfo?.codigoPostal,
      provincia: shippingInfo?.provincia,
    }),
  }).catch(() => null);
  const data = res ? await res.json().catch(() => ({})) : {};
  if (!res || !res.ok || !(Number(data.price) >= 0) || !data.label) return { error: data.error || 'No pudimos calcular el envío' };
  return { price: Number(data.price), label: String(data.label) };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

const MAX_LINES = 30;      // renglones distintos por pedido
const MAX_QTY = 100;       // unidades por renglón
const ORDERS_PER_HOUR = 10; // pedidos por cuenta

// Datos de entrega: se limpian y se controlan acá, no alcanza con lo que valida la página
function cleanShipping(raw: any): { data: Record<string, string> } | { error: string } {
  const fields: [string, string, number, boolean][] = [
    ['nombre', 'el nombre', 80, true], ['apellido', 'el apellido', 80, true], ['email', 'el email', 160, true],
    ['telefono', 'el teléfono', 40, true], ['direccion', 'la dirección', 160, true], ['depto', 'el piso o depto', 60, false],
    ['localidad', 'la localidad', 100, true], ['provincia', 'la provincia', 60, true],
    ['codigoPostal', 'el código postal', 12, true], ['notas', 'las notas', 1000, false],
  ];
  const data: Record<string, string> = {};
  for (const [key, label, max, required] of fields) {
    const value = String(raw?.[key] ?? '').replace(/[\u0000-\u0009\u000B-\u001F\u007F]+/g, ' ').trim();
    if (required && !value) return { error: `Falta ${label}` };
    if (value.length > max) return { error: `Revisá ${label}: es demasiado largo` };
    data[key] = key === 'notas' ? value : value.replace(/\s+/g, ' ');
  }
  if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(data.email)) return { error: 'El email no es válido' };
  if (!/\d{4}/.test(data.codigoPostal)) return { error: 'El código postal no es válido' };
  return { data };
}

// Los renglones del carrito: solo interesan el id, la cantidad y la opción elegida
function cleanItems(raw: any): { id: string; qty: number; variant: string | null }[] | null {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_LINES) return null;
  const items = raw.map((i: any) => ({ id: String(i?.id ?? ''), qty: i?.qty, variant: i?.variant ? String(i.variant) : null }));
  return items.every((i) => i.id && i.id.length <= 120 && Number.isInteger(i.qty) && i.qty > 0 && i.qty <= MAX_QTY) ? items : null;
}

async function handle(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization') ?? '';
    const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: userData, error: userError } = await supabase.auth.getUser();
    if (userError || !userData.user) {
      return json({ error: 'No autenticado' }, 401);
    }
    const user = userData.user;

    const body = await req.json();
    const items = cleanItems(body?.items);
    if (!items) return json({ error: 'Revisá el carrito: está vacío o tiene cantidades inválidas' }, 400);
    const clean = cleanShipping(body?.shippingInfo);
    if ('error' in clean) return json({ error: clean.error }, 400);
    const shippingInfo = clean.data;

    // El pedido lo escribe el servidor (service_role): los usuarios no tienen permiso para crear ni tocar pedidos
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: allowed, error: limitError } = await admin.rpc('lad_rate_limit', {
      p_bucket: 'pedido', p_key: user.id, p_max: ORDERS_PER_HOUR, p_seconds: 3600,
    });
    if (limitError) console.error('No se pudo controlar el límite de pedidos:', limitError.message);
    if (allowed === false) return json({ error: 'Hiciste muchos pedidos seguidos. Esperá un rato y probá de nuevo.' }, 429);

    // 1. Recalculamos el precio real de cada producto (ignoramos el price que mandó el navegador).
    const productIds = [...new Set(items.map((i: any) => i.id))];
    const { data: dbProducts, error: productsError } = await supabase
      .from('products')
      .select('id, name, price, line, stock, hidden, variant_options')
      .in('id', productIds);
    if (productsError) throw productsError;

    const productById = new Map(dbProducts.map((p: any) => [p.id, p]));
    for (const i of items) {
      if (!productById.has(i.id) || productById.get(i.id)!.hidden) return json({ error: 'Uno de los productos ya no está disponible' }, 400);
      // Los pisos se venden por consulta (precio variable), no por el carrito
      if (productById.get(i.id)!.line === 'flotantes') return json({ error: `${productById.get(i.id)!.name} se vende por consulta` }, 400);
      // La opción (color, medida) tiene que ser una de las que tiene cargadas el producto
      const options = String(productById.get(i.id)!.variant_options || '').split('\n').map((v) => v.trim()).filter(Boolean);
      if (i.variant && !options.includes(i.variant)) return json({ error: `La opción elegida de ${productById.get(i.id)!.name} ya no está disponible` }, 400);
    }

    // Stock suficiente (sumando las variantes del mismo producto). Se descuenta recién al aprobarse el pago (mp-webhook).
    const qtyByProduct = new Map<string, number>();
    for (const i of items) qtyByProduct.set(i.id, (qtyByProduct.get(i.id) || 0) + i.qty);
    for (const [id, qty] of qtyByProduct) {
      const p = productById.get(id)!;
      if (qty > p.stock) {
        return json({ error: p.stock > 0 ? `Solo quedan ${p.stock} unidades de ${p.name}` : `${p.name} está sin stock` }, 400);
      }
    }

    const pricedItems = items.map((i: any) => {
      const p = productById.get(i.id)!;
      return { id: p.id, name: p.name, price: p.price, qty: i.qty, variant: i.variant || null };
    });
    const subtotal = pricedItems.reduce((sum, i) => sum + i.price * i.qty, 0);

    // 2. Recalculamos el envío con quote-shipping (ignoramos el shippingCost del navegador).
    const shipping = await quoteShipping(pricedItems, shippingInfo);
    if ('error' in shipping) return json({ error: shipping.error }, 400);
    const shippingCost = shipping.price;

    const total = subtotal + shippingCost;

    // 3. Creamos el pedido (pendiente de pago) con los montos ya verificados.
    const { data: order, error: orderError } = await admin
      .from('orders')
      .insert({
        user_id: user.id,
        nombre: shippingInfo.nombre,
        apellido: shippingInfo.apellido,
        email: shippingInfo.email,
        telefono: shippingInfo.telefono,
        direccion: shippingInfo.direccion,
        depto: shippingInfo.depto || null,
        localidad: shippingInfo.localidad,
        provincia: shippingInfo.provincia,
        codigo_postal: shippingInfo.codigoPostal,
        notas: shippingInfo.notas || null,
        shipping_zone: shipping.label,
        shipping_cost: shippingCost,
        coupon_code: null,
        subtotal,
        discount: 0,
        total,
        payment_method: 'mp',
        payment_status: 'pendiente',
        order_status: 'preparando',
      })
      .select()
      .single();

    if (orderError) throw orderError;

    const orderItems = pricedItems.map((i) => ({
      order_id: order.id,
      product_id: i.id,
      qty: i.qty,
      unit_price: i.price,
      variant: i.variant,
    }));
    const { error: itemsError } = await admin.from('order_items').insert(orderItems);
    if (itemsError) {
      await admin.from('orders').delete().eq('id', order.id);  // no dejamos un pedido sin productos
      throw itemsError;
    }

    // 4. Creamos la preferencia de pago en Mercado Pago con los mismos precios verificados.
    // Mercado Pago devuelve al comprador siempre a nuestra web, nunca a una dirección que mande el navegador
    const siteUrl = siteOrigin(req);
    const mpResponse = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        items: [
          ...pricedItems.map((i) => ({
            title: i.variant ? `${i.name} (${i.variant})` : i.name,
            quantity: i.qty,
            unit_price: i.price,
            currency_id: 'ARS',
          })),
          // El envío se cobra como un ítem más, así Mercado Pago le cobra al
          // comprador productos + envío juntos (coincide con el "total" del pedido).
          // Si el envío a esa zona es gratis no se agrega: Mercado Pago no acepta ítems de $0.
          ...(shippingCost > 0 ? [{ title: shipping.label, quantity: 1, unit_price: shippingCost, currency_id: 'ARS' }] : []),
        ],
        payer: { name: shippingInfo.nombre, email: shippingInfo.email },
        back_urls: {
          success: `${siteUrl}/checkout.html?status=success&order_id=${order.id}`,
          failure: `${siteUrl}/checkout.html?status=failure&order_id=${order.id}`,
          pending: `${siteUrl}/checkout.html?status=pending&order_id=${order.id}`,
        },
        auto_return: 'approved',
        external_reference: String(order.id),
        notification_url: `${SUPABASE_URL}/functions/v1/mp-webhook`,
        // Lo que ve el comprador en el resumen de su tarjeta, para que reconozca el cobro
        statement_descriptor: 'LADFLOORING',
      }),
    });

    const preference = await mpResponse.json();
    if (!mpResponse.ok) {
      // Mercado Pago falló: revertimos el pedido que acabamos de crear para no dejarlo huérfano
      await admin.from('order_items').delete().eq('order_id', order.id);
      await admin.from('orders').delete().eq('id', order.id);
      throw new Error(preference.message || 'Error creando la preferencia de Mercado Pago');
    }

    // Mandamos el email de confirmación (no bloqueamos la respuesta si falla; waitUntil evita que se corte)
    const confirmation = fetch(`${SUPABASE_URL}/functions/v1/send-order-confirmation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: order.id }),
    }).catch((e) => console.error('Error invocando send-order-confirmation:', e));
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(confirmation);

    return json({ init_point: preference.init_point, order_id: order.id });
  } catch (err) {
    console.error(err);
    return json({ error: 'No pudimos procesar el pedido. Probá de nuevo en unos minutos.' }, 500);
  }
}

Deno.serve(async (req) => withCors(req, await handle(req)));
