/* Productos — leídos desde Supabase (antes eran datos mock hardcodeados) */

function ladFormatPrice(value) {
  return value.toLocaleString('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 });
}

function ladMapProduct(row) {
  return {
    id: row.id,
    name: row.name,
    line: row.line,
    category: row.category,
    price: row.price,
    oldPrice: row.old_price,
    img: row.image_url,
    stock: row.stock,
    hidden: row.hidden,
    description: row.description,
    usageInfo: row.usage_info,
    variantOptions: (row.variant_options || '').split('\n').map(v => v.trim()).filter(Boolean),
    family: row.family,
    usageTier: row.usage_tier,
    weightG: row.weight_g,
    lengthCm: row.length_cm,
    widthCm: row.width_cm,
    heightCm: row.height_cm
  };
}

/* Los pisos tienen precios muy variables: no se venden por el carrito, se consultan por WhatsApp. */
function ladIsConsultOnly(p) {
  return p.line === 'flotantes';
}

function ladConsultButtonHTML(p, extraClass = 'btn-sm') {
  const url = 'https://wa.me/5491126371921?text=' + encodeURIComponent(`Hola! Quiero consultar por el piso "${p.name}".`);
  return `<a href="${url}" target="_blank" rel="noopener" class="btn btn-whatsapp ${extraClass}">Consultar</a>`;
}

/* La familia "Spray Mop" (mopa + repuestos/accesorios) va siempre primero en
   la tienda; el resto de las familias se ordena alfabéticamente detrás. */
const LAD_FEATURED_FAMILY = 'spray mop';

async function ladGetProducts({ line, tier, includeHidden = false } = {}) {
  if (!ladSupabase) { console.warn('[Lad Flooring] Supabase no conectado — ladGetProducts() devuelve []'); return []; }
  let query = ladSupabase.from('products').select('*');
  if (!includeHidden) query = query.eq('hidden', false);
  if (line && line !== 'todos') query = query.eq('line', line);
  if (tier && tier !== 'todos') query = query.eq('usage_tier', tier);
  const { data, error } = await query;
  if (error) { console.error('[Lad Flooring] Error cargando productos:', error.message); return []; }
  const products = data.map(ladMapProduct);
  products.sort((a, b) => {
    const af = (a.family || '').toLowerCase();
    const bf = (b.family || '').toLowerCase();
    const aFeatured = af.includes(LAD_FEATURED_FAMILY) ? 0 : 1;
    const bFeatured = bf.includes(LAD_FEATURED_FAMILY) ? 0 : 1;
    if (aFeatured !== bFeatured) return aFeatured - bFeatured;
    if (af !== bf) {
      if (!af) return 1;
      if (!bf) return -1;
      return af.localeCompare(bf);
    }
    return a.name.localeCompare(b.name);
  });
  return products;
}

async function ladGetProductById(id) {
  if (!ladSupabase) { console.warn('[Lad Flooring] Supabase no conectado — ladGetProductById() devuelve null'); return null; }
  const { data, error } = await ladSupabase.from('products').select('*').eq('id', id).single();
  if (error) { console.error('[Lad Flooring] Error cargando producto:', error.message); return null; }
  return ladMapProduct(data);
}

async function ladGetProductImages(productId) {
  if (!ladSupabase) return [];
  const { data, error } = await ladSupabase.from('product_images').select('*').eq('product_id', productId).order('sort_order');
  if (error) { console.error('[Lad Flooring] Error cargando galería del producto:', error.message); return []; }
  return data;
}

/* Tarjeta de producto ("Vitrina"): la foto entera sobre un fondo cálido, etiqueta de línea,
   nombre, precio y botón redondo para agregar al carrito. La usan la tienda, los destacados
   del inicio y "Productos relacionados". */
const LAD_LINE_LABELS = { bona: 'Línea Bona', flotantes: 'Pisos flotantes' };
const LAD_CART_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 4h2l2.2 10.2a2 2 0 0 0 2 1.6h7.6a2 2 0 0 0 2-1.5L20.5 8H6.2"/><circle cx="10" cy="20" r="1.3"/><circle cx="17" cy="20" r="1.3"/></svg>';
const LAD_CHECK_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function ladProductCardHTML(p) {
  const url = `producto.html?id=${encodeURIComponent(p.id)}`;
  const tier = p.usageTier && typeof LAD_TIER_LABELS !== 'undefined' ? LAD_TIER_LABELS[p.usageTier] || p.usageTier : '';
  const tag = [LAD_LINE_LABELS[p.line], tier].filter(Boolean).join(' · ');
  const alt = ladEscape(p.name);
  const media = ladIsImageUrl(p.img)
    ? `<img src="${ladEscape(p.img)}" alt="${alt}" loading="lazy">`
    : `<div class="pcard-ph ph ${ladImgClass(p.img)}"></div>`;
  let action;
  if (ladIsConsultOnly(p)) {
    action = `<span class="price-consult">Precio a consultar</span>${ladConsultButtonHTML(p)}`;
  } else {
    const price = `<span>${p.oldPrice ? `<span class="price-old">${ladFormatPrice(p.oldPrice)}</span>` : ''}<span class="price">${ladFormatPrice(p.price)}</span></span>`;
    action = price + (p.stock > 0
      ? `<button type="button" class="pcard-add" aria-label="Agregar ${alt} al carrito" title="Agregar al carrito" onclick="ladAddToCart(${ladJsArg(p.id)}); ladCardAdded(this);">${LAD_CART_ICON}</button>`
      : `<span class="pcard-na">No disponible</span>`);
  }
  return `
    <div class="pcard">
      <a href="${url}" class="pcard-tile">${tag ? `<span class="pcard-tag">${ladEscape(tag)}</span>` : ''}${media}</a>
      <div class="pcard-info">
        <h3><a href="${url}">${alt}</a></h3>
        <div class="pcard-row">${action}</div>
      </div>
    </div>`;
}

function ladCardAdded(btn) {
  btn.classList.add('is-added');
  btn.innerHTML = LAD_CHECK_ICON;
  clearTimeout(btn._ladTimer);
  btn._ladTimer = setTimeout(() => { btn.classList.remove('is-added'); btn.innerHTML = LAD_CART_ICON; }, 1300);
}
