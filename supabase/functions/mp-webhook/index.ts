// Edge Function: mp-webhook
// Mercado Pago llama a esta URL cada vez que cambia el estado de un pago.
// Nunca confiamos en el contenido del aviso a ciegas: volvemos a consultarle
// a Mercado Pago el estado real del pago antes de actualizar el pedido.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.121.0';

const MP_ACCESS_TOKEN = Deno.env.get('MP_ACCESS_TOKEN')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

Deno.serve(async (req) => {
  try {
    const url = new URL(req.url);
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};

    const paymentId = body?.data?.id || url.searchParams.get('data.id') || url.searchParams.get('id');
    const topic = body?.type || url.searchParams.get('type') || url.searchParams.get('topic');

    // Solo nos interesan las notificaciones de pagos
    if (!paymentId || topic !== 'payment') {
      return new Response('ok', { status: 200 });
    }
    // El número de pago son solo dígitos: cualquier otra cosa no viene de Mercado Pago
    if (!/^\d{1,25}$/.test(String(paymentId))) return new Response('ok', { status: 200 });

    const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${MP_ACCESS_TOKEN}` },
    });
    const payment = await mpRes.json();
    if (!mpRes.ok) {
      console.error('Error consultando el pago en Mercado Pago:', mpRes.status, payment?.message ?? '');
      return new Response('error consultando el pago', { status: 200 });
    }

    const orderId = payment.external_reference;
    if (!orderId) return new Response('ok', { status: 200 });

    let paymentStatus = 'pendiente';
    if (payment.status === 'approved') paymentStatus = 'aprobado';
    else if (payment.status === 'rejected' || payment.status === 'cancelled') paymentStatus = 'rechazado';

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('id, total, payment_method, payment_status')
      .eq('id', orderId)
      .maybeSingle();
    if (orderError && orderError.code !== '22P02') {  // 22P02: el número de pedido no es válido; el resto es una falla pasajera
      console.error('Error buscando el pedido:', orderError.message);
      return new Response('error', { status: 500 });  // Mercado Pago vuelve a avisar más tarde
    }
    if (!order || order.payment_method !== 'mp') {
      console.error(`Aviso del pago ${paymentId} para un pedido que no existe o no es de Mercado Pago (${orderId})`);
      return new Response('ok', { status: 200 });
    }

    // Lo que se pagó tiene que alcanzar para el total del pedido, y en pesos. Si no, no se aprueba solo: queda para revisar.
    const paid = Number(payment.transaction_amount);
    if (paymentStatus === 'aprobado' && (payment.currency_id !== 'ARS' || !(paid >= Number(order.total) - 1))) {
      console.error(`REVISAR: el pago ${paymentId} del pedido ${orderId} es de ${paid} ${payment.currency_id} y el total es ${order.total}. No se aprueba.`);
      return new Response('ok', { status: 200 });
    }

    // Un pedido ya aprobado no cambia por el aviso de otro intento de pago (por ejemplo, una tarjeta rechazada antes).
    // Solo lo cambia una devolución o un contracargo.
    const reversed = payment.status === 'refunded' || payment.status === 'charged_back';
    if (order.payment_status === 'aprobado' && paymentStatus !== 'aprobado' && !reversed) return new Response('ok', { status: 200 });

    console.log(`Pedido ${orderId}: payment_status=${paymentStatus} (pago ${paymentId}, estado MP=${payment.status})`);
    const { error: updateError } = await supabase.from('orders').update({ payment_status: paymentStatus }).eq('id', order.id);
    if (updateError) {
      console.error('Error actualizando el pedido:', updateError.message);
      return new Response('error', { status: 500 });  // Mercado Pago vuelve a avisar más tarde
    }

    // Pago aprobado: descontamos el stock (la función ignora pedidos que ya lo descontaron)
    if (paymentStatus === 'aprobado') {
      const { error: stockError } = await supabase.rpc('lad_apply_order_stock', { p_order_id: String(orderId) });
      if (stockError) console.error('Error descontando stock del pedido', orderId, stockError);

      // Avisamos a Lad Flooring que entró un pedido pagado (la función avisa una sola vez por pedido)
      const notifyRes = await fetch(`${SUPABASE_URL}/functions/v1/notify-new-order`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId }),
      }).catch((e) => { console.error('Error invocando notify-new-order:', e); return null; });
      if (notifyRes && !notifyRes.ok) console.error('notify-new-order respondió', notifyRes.status, await notifyRes.text());

      // Le avisamos al cliente que su pago fue aprobado (la función manda una sola vez por pedido)
      const approvedRes = await fetch(`${SUPABASE_URL}/functions/v1/send-payment-approved`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId }),
      }).catch((e) => { console.error('Error invocando send-payment-approved:', e); return null; });
      if (approvedRes && !approvedRes.ok) console.error('send-payment-approved respondió', approvedRes.status, await approvedRes.text());
    }

    return new Response('ok', { status: 200 });
  } catch (err) {
    console.error(err);
    return new Response('error', { status: 500 });
  }
});
