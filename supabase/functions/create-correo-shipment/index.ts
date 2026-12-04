// Edge Function: create-correo-shipment
// Crea el envío de un pedido en la cuenta MiCorreo de Lad (API MiCorreo: POST /shipping/import),
// para no tener que cargar a mano los datos del cliente. Después, en la web de MiCorreo, se paga
// e imprime la etiqueta (eso la API no lo hace) y el número de seguimiento se carga en "Despachar".
//
// Solo la puede invocar un usuario logueado con rol admin (se verifica acá, no confiamos en el front).
// El admin revisa y corrige en un formulario la dirección, el peso y las medidas antes de mandarlo;
// esta función toma esos datos y el resto (cliente, valor declarado) del pedido guardado.
//
// Secretos: los mismos de quote-shipping (CORREO_API_USER, CORREO_API_PASSWORD, y CORREO_CUSTOMER_ID
// o CORREO_EMAIL + CORREO_PASSWORD; CORREO_ENV=test para el ambiente de prueba).
// Requiere la columna orders.correo_imported_at (supabase/orders_correo.sql).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const CORREO_API_USER = Deno.env.get('CORREO_API_USER') || '';
const CORREO_API_PASSWORD = Deno.env.get('CORREO_API_PASSWORD') || '';
const CORREO_EMAIL = Deno.env.get('CORREO_EMAIL') || '';
const CORREO_PASSWORD = Deno.env.get('CORREO_PASSWORD') || '';
const CORREO_BASE = Deno.env.get('CORREO_ENV') === 'test'
  ? 'https://apitest.correoargentino.com.ar/micorreo/v1'
  : 'https://api.correoargentino.com.ar/micorreo/v1';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// Códigos de provincia de MiCorreo
const PROVINCE_CODES = new Set(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'K', 'L', 'M', 'N', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z']);
const MAX_SIDE_CM = 255;      // máximo por lado para /shipping/import
const MAX_WEIGHT_G = 50000;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function text(v: unknown, max = 100) {
  return String(v ?? '').trim().slice(0, max);
}

/* Token y customerId de MiCorreo, guardados en memoria mientras la función siga activa */
let cachedToken: { token: string; expiresAt: number } | null = null;
let cachedCustomerId: string | null = Deno.env.get('CORREO_CUSTOMER_ID') || null;

async function correoToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;
  const res = await fetch(`${CORREO_BASE}/token`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(`${CORREO_API_USER}:${CORREO_API_PASSWORD}`) },
  });
  if (!res.ok) throw new Error(`Correo /token ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const parsed = Date.parse(String(data.expires || '').replace(' ', 'T') + '-03:00');
  cachedToken = { token: data.token, expiresAt: Number.isFinite(parsed) ? parsed : Date.now() + 30 * 60_000 };
  return cachedToken.token;
}

async function correoCustomerId(token: string) {
  if (cachedCustomerId) return cachedCustomerId;
  const res = await fetch(`${CORREO_BASE}/users/validate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: CORREO_EMAIL, password: CORREO_PASSWORD }),
  });
  if (!res.ok) throw new Error(`Correo /users/validate ${res.status}: ${await res.text()}`);
  cachedCustomerId = (await res.json()).customerId;
  return cachedCustomerId!;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // 1. Quien llama tiene que estar logueado y ser admin.
    const authHeader = req.headers.get('Authorization') ?? '';
    const authed = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userError } = await authed.auth.getUser();
    if (userError || !userData.user) return json({ error: 'No autenticado' }, 401);

    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: profile, error: profileError } = await admin.from('profiles').select('role').eq('id', userData.user.id).single();
    if (profileError) return json({ error: 'Error verificando permisos: ' + profileError.message }, 500);
    if (!profile || profile.role !== 'admin') return json({ error: 'No tenés permisos de administrador' }, 403);

    if (!CORREO_API_USER || !CORREO_API_PASSWORD || !(cachedCustomerId || (CORREO_EMAIL && CORREO_PASSWORD))) {
      return json({ error: 'Faltan las credenciales de Correo Argentino en los secretos de Supabase' }, 500);
    }

    // 2. Datos que revisó el admin en el formulario.
    const { orderId, address, pkg } = await req.json();
    if (!orderId) return json({ error: 'Falta el pedido' }, 400);

    const { data: order, error: orderError } = await admin.from('orders').select('*').eq('id', orderId).single();
    if (orderError || !order) return json({ error: 'No encontramos el pedido' }, 404);

    const streetName = text(address?.streetName);
    const streetNumber = text(address?.streetNumber, 10);
    const city = text(address?.city);
    const provinceCode = text(address?.provinceCode, 1).toUpperCase();
    const postalCode = (text(address?.postalCode, 10).match(/\d{4}/) || [''])[0];
    if (!streetName || !streetNumber) return json({ error: 'Falta la calle o el número de la dirección' }, 400);
    if (!city) return json({ error: 'Falta la localidad' }, 400);
    if (!PROVINCE_CODES.has(provinceCode)) return json({ error: 'Provincia inválida' }, 400);
    if (!postalCode) return json({ error: 'Código postal inválido (tienen que ser 4 números)' }, 400);

    const weight = Math.round(Number(pkg?.weight));
    const dims = ['height', 'length', 'width'].map((k) => Math.round(Number(pkg?.[k])));
    if (!(weight > 0 && weight <= MAX_WEIGHT_G)) return json({ error: `El peso tiene que estar entre 1 y ${MAX_WEIGHT_G} gramos` }, 400);
    if (dims.some((d) => !(d > 0 && d <= MAX_SIDE_CM))) return json({ error: `Cada medida tiene que estar entre 1 y ${MAX_SIDE_CM} cm` }, 400);

    // Valor declarado: lo que pagó el cliente por los productos (sin el envío)
    const declaredValue = Math.max(1, Math.round(Number(order.subtotal) || (Number(order.total) - Number(order.shipping_cost)) || 1));

    // 3. Creamos el envío en MiCorreo.
    const token = await correoToken();
    const customerId = await correoCustomerId(token);
    const body = {
      customerId,
      extOrderId: `LAD-${order.id}`,
      orderNumber: String(order.id),
      recipient: {
        name: text(`${order.nombre ?? ''} ${order.apellido ?? ''}`),
        email: text(order.email),
        phone: '',
        cellPhone: text(order.telefono, 30),
      },
      shipping: {
        deliveryType: 'D',
        agency: null,
        address: {
          streetName,
          streetNumber,
          floor: text(address?.floor, 10),
          apartment: text(address?.apartment, 10),
          city,
          provinceCode,
          postalCode,
        },
        weight,
        declaredValue,
        height: dims[0],
        length: dims[1],
        width: dims[2],
      },
    };

    const res = await fetch(`${CORREO_BASE}/shipping/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    let data: any = null;
    try { data = JSON.parse(raw); } catch { /* respuesta sin JSON */ }

    const alreadyImported = !res.ok && /ya fue importad/i.test(String(data?.message || raw));
    if (!res.ok && !alreadyImported) {
      console.error('Correo /shipping/import', res.status, raw);
      return json({ error: 'Correo Argentino rechazó el envío: ' + (data?.message || raw || res.status) }, 502);
    }

    await admin.from('orders').update({ correo_imported_at: new Date().toISOString() }).eq('id', order.id);
    return json({ ok: true, alreadyImported, createdAt: data?.createdAt || null });
  } catch (err) {
    console.error(err);
    return json({ error: err.message }, 500);
  }
});
