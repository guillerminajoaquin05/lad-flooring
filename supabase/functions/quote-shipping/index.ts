// Edge Function: quote-shipping
// Calcula el costo de envío de un carrito. Es la única fuente de verdad del envío: la usan el checkout
// (para mostrarlo) y create-order / create-mp-preference (para cobrarlo).
//
// Orden en que se intenta cotizar:
//   1. Correo Argentino (API MiCorreo), si están cargadas sus credenciales: envío a domicilio en vivo
//      según el código postal y el peso/medidas de los productos, más el recargo del admin.
//   2. Andreani, si están cargados el número de cliente y de contrato (hoy no los tenemos).
//   3. Si no hay ninguno, o no responden: el precio fijo de la zona, que se edita en el admin
//      (Configuración → Envíos, guardado en site_settings 'envios'.zonas).
//
// Secretos (Supabase → Edge Functions → Secrets):
//   CORREO_API_USER, CORREO_API_PASSWORD  usuario y clave de la API (los da Correo, distintos para test y producción)
//   CORREO_CUSTOMER_ID                    id de cliente de MiCorreo; si no se carga, se obtiene con
//   CORREO_EMAIL, CORREO_PASSWORD         el email y la contraseña de la cuenta MiCorreo
//   CORREO_ENV                            "test" para el ambiente de prueba; vacío = producción
//   ANDREANI_CLIENTE, ANDREANI_CONTRATO   opcional: número de cliente y de contrato de Andreani
//   ANDREANI_SUCURSAL                     opcional: sucursal de origen, si el contrato la pide
//
// El código postal de origen sale de site_settings 'envios'.origen_cp (1118, la sede de Lad).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.121.0';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const QUOTES_PER_HOUR = 120;  // cotizaciones por cuenta

const CORREO_API_USER = Deno.env.get('CORREO_API_USER') || '';
const CORREO_API_PASSWORD = Deno.env.get('CORREO_API_PASSWORD') || '';
const CORREO_EMAIL = Deno.env.get('CORREO_EMAIL') || '';
const CORREO_PASSWORD = Deno.env.get('CORREO_PASSWORD') || '';
const CORREO_BASE = Deno.env.get('CORREO_ENV') === 'test'
  ? 'https://apitest.correoargentino.com.ar/micorreo/v1'
  : 'https://api.correoargentino.com.ar/micorreo/v1';

const ANDREANI_CLIENTE = Deno.env.get('ANDREANI_CLIENTE') || '';
const ANDREANI_CONTRATO = Deno.env.get('ANDREANI_CONTRATO') || '';
const ANDREANI_SUCURSAL = Deno.env.get('ANDREANI_SUCURSAL') || '';
const ANDREANI_BASE = 'https://apis.andreani.com';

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

/* Tarifa fija por zona: se usa si no se pudo cotizar en vivo.
   Los precios se editan en el admin (site_settings 'envios'.zonas); estos son los de respaldo. */
const SHIPPING_ZONES: Record<string, { label: string; price: number }> = {
  caba: { label: 'Envío CABA', price: 16300 },
  gba: { label: 'Envío GBA', price: 16300 },
  cercano: { label: 'Envío Interior (zona cercana)', price: 24300 },
  lejano: { label: 'Envío Interior (zona lejana)', price: 26200 },
};
const PROVINCE_ZONES: Record<string, string> = {
  'Ciudad Autónoma de Buenos Aires': 'caba',
  'Buenos Aires': 'gba',
  'Córdoba': 'cercano', 'Entre Ríos': 'cercano', 'La Pampa': 'cercano', 'Mendoza': 'cercano',
  'San Juan': 'cercano', 'San Luis': 'cercano', 'Santa Fe': 'cercano',
  'Catamarca': 'lejano', 'Chaco': 'lejano', 'Chubut': 'lejano', 'Corrientes': 'lejano', 'Formosa': 'lejano',
  'Jujuy': 'lejano', 'La Rioja': 'lejano', 'Misiones': 'lejano', 'Neuquén': 'lejano', 'Río Negro': 'lejano',
  'Salta': 'lejano', 'Santa Cruz': 'lejano', 'Santiago del Estero': 'lejano', 'Tierra del Fuego': 'lejano',
  'Tucumán': 'lejano',
};

// Producto sin peso/medidas cargados: lo tratamos como una botella de 1 L (1,2 kg, 26 x 10 x 10 cm)
const DEFAULT_PACKAGE = { weight: 1200, length: 26, width: 10, height: 10 };
// Límites de cotización (MiCorreo, manual de mayo 2026); más que esto se cobra la tarifa fija
const MAX_WEIGHT_G = 50000;
const MAX_SIDE_CM = 200;
const MAX_SIDES_SUM_CM = 300;

type Dim = { quantity: number; weight: number; height: number; width: number; length: number };
type Quote = { source: string; price: number; label: string; deliveryTimeMin: number | null; deliveryTimeMax: number | null };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// "C1425ABC", "1425", "B1842ZAB" → "1425"
function normalizePostalCode(cp: unknown) {
  const m = String(cp ?? '').match(/\d{4}/);
  return m ? m[0] : null;
}

/* ---------- Correo Argentino (API MiCorreo) ---------- */

// Token y customerId de MiCorreo, guardados en memoria mientras la función siga activa
let cachedToken: { token: string; expiresAt: number } | null = null;
let cachedCustomerId: string | null = Deno.env.get('CORREO_CUSTOMER_ID') || null;

function correoReady() {
  return !!(CORREO_API_USER && CORREO_API_PASSWORD && (cachedCustomerId || (CORREO_EMAIL && CORREO_PASSWORD)));
}

async function correoToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.token;
  const res = await fetch(`${CORREO_BASE}/token`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(`${CORREO_API_USER}:${CORREO_API_PASSWORD}`) },
  });
  if (!res.ok) throw new Error(`Correo /token ${res.status}: ${await res.text()}`);
  const data = await res.json();
  // "expires": "2022-04-26 21:16:20" (hora de Argentina). Si no se puede leer, lo renovamos en 30 minutos.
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

async function postRates(path: string, token: string, body: unknown) {
  const res = await fetch(`${CORREO_BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Correo ${path} ${res.status}: ${await res.text()}`);
  const rates = ((await res.json()).rates || []).filter((r: any) => r.deliveredType === 'D' && Number(r.price) > 0);
  if (!rates.length) throw new Error(`Correo ${path} no devolvió tarifas a domicilio`);
  // La más barata (normalmente "Correo Argentino Clasico")
  return rates.sort((a: any, b: any) => Number(a.price) - Number(b.price))[0];
}

// Arma un solo paquete a mano: suma de pesos, el largo y el ancho del producto más grande y las alturas apiladas
function stackByHand(dims: Dim[]) {
  const pkg = { weight: 0, length: 0, width: 0, height: 0 };
  for (const d of dims) {
    pkg.weight += d.weight * d.quantity;
    pkg.length = Math.max(pkg.length, d.length);
    pkg.width = Math.max(pkg.width, d.width);
    pkg.height += d.height * d.quantity;
  }
  return pkg;
}

async function correoQuote(originCp: string, destCp: string, dims: Dim[], recargo: number): Promise<Quote> {
  const token = await correoToken();
  const customerId = await correoCustomerId(token);
  const base = { customerId, postalCodeOrigin: originCp, postalCodeDestination: destCp, deliveredType: 'D' };
  let rate;
  try {
    // Correo apila los productos y cotiza el paquete resultante (/rates/packages, manual 2026)
    rate = await postRates('/rates/packages', token, { ...base, dimensions: dims });
  } catch (e) {
    // Si esa opción no está habilitada para la cuenta, apilamos nosotros y usamos /rates
    console.warn('No se pudo cotizar con /rates/packages, pruebo con /rates:', e);
    const pkg = stackByHand(dims);
    if (pkg.height > MAX_SIDE_CM || pkg.length + pkg.width + pkg.height > MAX_SIDES_SUM_CM) {
      throw new Error('El paquete armado a mano supera las medidas máximas');
    }
    rate = await postRates('/rates', token, { ...base, dimensions: pkg });
  }
  const name = String(rate.productName || 'envío');
  return {
    source: 'correo',
    price: Math.ceil(Number(rate.price) + recargo),
    label: (/^correo argentino/i.test(name) ? name : `Correo Argentino — ${name}`) + ' a domicilio',
    deliveryTimeMin: rate.deliveryTimeMin || null,
    deliveryTimeMax: rate.deliveryTimeMax || null,
  };
}

/* ---------- Andreani (GET /v1/tarifas) ---------- */

function andreaniReady() {
  return !!(ANDREANI_CLIENTE && ANDREANI_CONTRATO);
}

/* Solo necesita el número de cliente y de contrato. Volumen en cm³, peso en kilos y valor declarado en pesos. */
async function andreaniQuote(destCp: string, dims: Dim[], declaredValue: number, recargo: number): Promise<Quote> {
  const volume = dims.reduce((s, d) => s + d.length * d.width * d.height * d.quantity, 0);
  const kilos = dims.reduce((s, d) => s + d.weight * d.quantity, 0) / 1000;
  const params = new URLSearchParams({
    cpDestino: destCp,
    contrato: ANDREANI_CONTRATO,
    cliente: ANDREANI_CLIENTE,
    sucursalOrigen: ANDREANI_SUCURSAL,
    'bultos[0][valorDeclarado]': String(Math.max(1, Math.round(declaredValue))),
    'bultos[0][volumen]': String(Math.max(1, Math.round(volume))),
    'bultos[0][kilos]': String(Math.max(0.01, Math.round(kilos * 100) / 100)),
  });
  const res = await fetch(`${ANDREANI_BASE}/v1/tarifas?${params}`);
  if (!res.ok) throw new Error(`Andreani /v1/tarifas ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const price = parseFloat(data?.tarifaConIva?.total);
  if (!(price > 0)) throw new Error('Andreani no devolvió una tarifa');
  return {
    source: 'andreani',
    price: Math.ceil(price + recargo),
    label: 'Andreani — envío a domicilio',
    deliveryTimeMin: null,
    deliveryTimeMax: null,
  };
}

async function handle(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // Cotiza para nuestras propias funciones (create-order, create-mp-preference) o para alguien con la sesión
    // iniciada (checkout y admin). Así nadie de afuera puede gastar consultas con la cuenta de Correo.
    const authHeader = req.headers.get('Authorization') ?? '';
    if (authHeader !== `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`) {
      const authed = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { global: { headers: { Authorization: authHeader } } });
      const { data: userData, error: userError } = await authed.auth.getUser();
      if (userError || !userData.user) return json({ error: 'No autenticado' }, 401);
      const { data: allowed, error: limitError } = await createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
        .rpc('lad_rate_limit', { p_bucket: 'cotizar-envio', p_key: userData.user.id, p_max: QUOTES_PER_HOUR, p_seconds: 3600 });
      if (limitError) console.error('No se pudo controlar el límite de cotizaciones:', limitError.message);
      if (allowed === false) return json({ error: 'Demasiadas consultas seguidas. Esperá un rato.' }, 429);
    }

    const { items, postalCode, provincia } = await req.json();
    if (Array.isArray(items) && items.length > 30) return json({ error: 'Demasiados productos' }, 400);

    const zoneKey = PROVINCE_ZONES[provincia];
    if (!zoneKey) return json({ error: 'Provincia de envío inválida' }, 400);

    const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    const { data: setting } = await supabase.from('site_settings').select('value').eq('key', 'envios').maybeSingle();
    const recargo = Math.max(0, Number(setting?.value?.recargo) || 0);
    // Precio de la zona cargado en el admin; si no hay uno válido, el de respaldo de arriba
    const savedZonePrice = setting?.value?.zonas?.[zoneKey];
    const zonePrice = savedZonePrice === '' || savedZonePrice == null ? NaN : Number(savedZonePrice);
    const fixed = {
      source: 'fixed',
      price: Number.isFinite(zonePrice) && zonePrice >= 0 ? Math.round(zonePrice) : SHIPPING_ZONES[zoneKey].price,
      label: SHIPPING_ZONES[zoneKey].label,
    };

    if (!correoReady() && !andreaniReady()) return json(fixed);
    const destCp = normalizePostalCode(postalCode);
    if (!destCp || !Array.isArray(items) || !items.length) return json(fixed);

    // Peso, medidas y precio de cada producto (los que no tienen peso/medidas usan la caja por defecto)
    const ids = [...new Set(items.map((i: any) => i.id))];
    const { data: products } = await supabase
      .from('products')
      .select('id, price, weight_g, length_cm, width_cm, height_cm')
      .in('id', ids);
    const byId = new Map((products || []).map((p: any) => [p.id, p]));
    const dims: Dim[] = items.map((i: any) => {
      const p: any = byId.get(i.id) || {};
      return {
        quantity: Math.max(1, parseInt(i.qty) || 1),
        weight: p.weight_g || DEFAULT_PACKAGE.weight,
        height: p.height_cm || DEFAULT_PACKAGE.height,
        width: p.width_cm || DEFAULT_PACKAGE.width,
        length: p.length_cm || DEFAULT_PACKAGE.length,
      };
    });
    // Demasiado pesado o algún producto más grande que lo que se cotiza: tarifa fija (se coordina aparte)
    const totalWeight = dims.reduce((s, d) => s + d.weight * d.quantity, 0);
    if (totalWeight > MAX_WEIGHT_G || dims.some((d) => Math.max(d.height, d.width, d.length) > MAX_SIDE_CM)) return json(fixed);

    if (correoReady()) {
      const originCp = normalizePostalCode(setting?.value?.origen_cp);
      if (originCp) {
        try {
          return json(await correoQuote(originCp, destCp, dims, recargo));
        } catch (e) {
          console.error('No se pudo cotizar con Correo Argentino:', e);
        }
      } else {
        console.error('Falta el código postal de origen (site_settings envios.origen_cp): no se cotiza con Correo');
      }
    }

    if (andreaniReady()) {
      const declaredValue = items.reduce((s: number, i: any) => s + (Number(byId.get(i.id)?.price) || 0) * Math.max(1, parseInt(i.qty) || 1), 0);
      try {
        return json(await andreaniQuote(destCp, dims, declaredValue, recargo));
      } catch (e) {
        console.error('No se pudo cotizar con Andreani:', e);
      }
    }

    return json(fixed);
  } catch (err) {
    console.error(err);
    return json({ error: 'No pudimos calcular el envío' }, 500);
  }
}

Deno.serve(async (req) => withCors(req, await handle(req)));
