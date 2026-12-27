// Avisos push para quienes usan la versión web (iPhone):
//  - 9:00 a.m.: pagos próximos a vencer (solo nombre y fecha, sin montos) y avisos de corte (día del corte y día siguiente).
//  - cada 15 min: avisos de pagos compartidos ("ya pagué mi parte", confirmaciones y recordatorios).
const admin = require('firebase-admin');
const webpush = require('web-push');
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SA)) });
webpush.setVapidDetails('mailto:avisos@mispagos.app', process.env.VAPID_PUBLIC, process.env.VAPID_PRIVATE);
const prueba = process.env.PRUEBA === 'true';
// 13.9: GitHub corre el robot pocas veces al día (a veces se salta la corrida de las 9:00), así que lo diario lo hace
// la PRIMERA corrida después de las 9:00 de Monterrey; la fecha queda en robot/estado para no repetirlo ese día.
const horaMty = +new Intl.DateTimeFormat('en-US', { timeZone: 'America/Monterrey', hour: 'numeric', hour12: false }).format(new Date()) % 24;
let diario = prueba;
const hoyISO = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey' }).format(new Date());
function dia(s){
  if(typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
  const t = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0,10) === s ? t / 86400000 : NaN;
}
function parteDestinatario(f){
  const numero = v => Number(String(v || '').replace(/[$,\s]/g,'')) || 0;
  const total = numero(f.monto);
  if(f.fijoCreador != null && f.fijoCreador !== '') return Math.max(0,total - numero(f.fijoCreador));
  const pct = Number.isFinite(f.parteCreador) ? f.parteCreador : 50;
  return total * Math.max(0,Math.min(100,100-pct)) / 100;
}
const cuando = d => d < 0 ? 'ya venció' : d === 0 ? 'vence hoy' : d === 1 ? 'vence mañana' : `vence en ${d} días`;
const sinPrefijo = n => String(n || '').replace(/^Pagar |^Pago /, '');
(async () => {
  const db = admin.firestore();
  let enviados = 0, fallos = 0;
  const estadoRef = db.collection('robot').doc('estado');
  const inicio = Date.now();
  const estado = prueba ? {} : (await estadoRef.get()).data() || {};
  const mandar = async (ref, sub, msg) => {
    try {
      // Mantener margen para el cifrado Web Push incluso con nombres largos y emojis.
      let payload = JSON.stringify(msg);
      if(Buffer.byteLength(payload) > 3500) payload = JSON.stringify({
        title:Array.from(msg.title).slice(0,120).join(''),body:'Abre Mis Pagos para ver los detalles.'
      });
      await webpush.sendNotification(JSON.parse(sub), payload, {timeout:15000});
      enviados++;
      return true;
    } catch (e) {
      if(e.statusCode === 404 || e.statusCode === 410 || e instanceof SyntaxError){
        // No borrar una suscripción nueva registrada durante el envío.
        await db.runTransaction(async tx => {
          const actual = await tx.get(ref);
          if(actual.exists && actual.data().sub === sub) tx.update(ref, {sub:admin.firestore.FieldValue.delete()});
        });
        return true;
      }
      fallos++;
      return false;
    }
  };
  // Conservar el último recorrido completo. Solapar una hora para absorber diferencias de reloj.
  if(!prueba) try {
    const desde = Math.max(inicio - 7*86400000, Math.min(inicio, Number(estado.compartidosHasta) || inicio - 86400000) - 3600000);
    const docs = await db.collection('compartidos').where('actualizado', '>', desde).get();
    const subDe = async correo => {   // aviso push de la persona con ese correo (si lo activó en su iPhone)
      if (!correo) return null;
      const us = await db.collection('usuarios').where('correo', '==', String(correo).toLowerCase()).limit(1).get();
      if (us.empty) return null;
      const av = await db.collection('avisos').doc(us.docs[0].id).get();
      return av.exists && av.data().sub ? av : null;
    };
    for (const d of docs.docs) try {
      const f = d.data(), nom = sinPrefijo(f.nombre);
      const enviar = async (correo, msg, marca) => {
        if(!correo || !Array.isArray(f.participantes) || !f.participantes.includes(correo)) return;
        const av = await subDe(correo);
        if(!av || await mandar(av.ref, av.data().sub, msg)) await d.ref.update(marca);
      };
      if(f.estado === 'pendiente' && !f.pushInv){
        const parte = parteDestinatario(f);
        await enviar(f.otroCorreo, {
          title:`${f.creadorNombre || 'Alguien'} compartió un pago contigo`,
          body:`${nom}${parte > 0 ? ': te toca $' + parte.toLocaleString('es-MX',{maximumFractionDigits:2}) : ''}. Ábrelo en Mis Pagos para aceptarlo.`
        }, {pushInv:true});
      }
      if(f.pushInv && ['aceptado','rechazado'].includes(f.estado) && f.pushEst !== f.estado){
        const otro = f.otroNombre || 'La otra persona';
        await enviar(f.creadorCorreo, f.estado === 'aceptado'
          ? {title:`${otro} aceptó el pago compartido`, body:`${nom}: ya le toca su parte.`}
          : {title:`${otro} rechazó el pago compartido`, body:`Revisa ${nom} en Mis Pagos.`}, {pushEst:f.estado});
      }
      if(f.solicitud && f.solicitud !== f.pushSol){
        let so = {}; try { so = JSON.parse(f.solicitud) || {}; } catch {}
        await enviar(f.creadorCorreo, {title:`${so.de || f.otroNombre || 'La otra persona'} pide un cambio en ${nom}`,
          body:'Ábrelo en Mis Pagos para aprobarlo o rechazarlo.'}, {pushSol:f.solicitud});
      }
      let ro; try { ro = JSON.parse(f.recordatorio || 'null'); } catch { continue; }
      if(!ro || !Number.isFinite(ro.t) || ro.t <= (f.pushT || 0)) continue;
      const emisor = String(ro.deCorreo || '').toLowerCase();
      if(!Array.isArray(f.participantes) || !f.participantes.includes(emisor)) continue;
      const para = f.participantes.find(c => c && c !== emisor);
      const msg = ro.tipo === 'pagueParte' ? {title:`${ro.de} ya te pagó su parte`,body:`${nom}: ábrelo en Mis Pagos para confirmar que lo recibiste.`}
        : ro.tipo === 'parteOk' ? {title:`${ro.de} confirmó tu pago`, body:`${nom} ya aparece como pagado.`}
        : ro.tipo === 'confirmar' ? {title:`${ro.de} te pide confirmar un pago`, body:ro.msg || nom}
        : {title:`${ro.de} te recuerda un pago`, body:ro.msg || nom};
      await enviar(para,msg,{pushT:ro.t});
    } catch { fallos++; }
    if(!fallos) await estadoRef.set({compartidosHasta:inicio}, {merge:true});
  } catch { fallos++; }
  // La prueba manual nunca procesa movimientos reales ni cambia la marca diaria.
  if(!prueba) diario = horaMty >= 9 && estado.diario !== hoyISO;
  const previos = fallos;
  if (diario) {
    // 2a) recordatorio automático a quien comparte un pago contigo: 2 días antes, 1 día antes y el día límite
    if(!prueba) try {
      const todos = await db.collection('compartidos').where('estado', '==', 'aceptado').get();
      for (const d of todos.docs) try {
        const f = d.data();
        if (!Array.isArray(f.participantes) || !f.participantes.includes(f.otroCorreo) || !Number.isFinite(dia(f.vence)) || f.pagadoV === f.vence || f.parteOk === f.vence || f.autoRec === false || !f.otroCorreo) continue;
        const dd = dia(f.vence) - dia(hoyISO); if (dd < 0 || dd > 2) continue;
        const clave = f.vence + ':' + dd; if ((f.autoT || '') === clave) continue;
        let ro = null; try { ro = JSON.parse(f.recordatorio || 'null'); } catch (e) { }
        if (ro && (ro.tipo === 'pagueParte' || ro.tipo === 'parteOk') && ro.v === f.vence) continue;   // ya pagó su parte de este periodo
        if(ro && ro.t > (f.pushT || 0)) continue;
        const otra = parteDestinatario(f);
        const nom = sinPrefijo(f.nombre);
        const [yy, mm, dd0] = f.vence.split('-').map(Number);
        const fecha = dd0 + ' ' + ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'][mm - 1];
        // 13.5.1: es automático, así que NO se presenta como si lo mandara quien creó el pago (antes decía
        // "Gabriela te recuerda un pago" y saludaba con el correo). Va firmado por Mis Pagos y sin saludo.
        const vence = dd === 0 ? 'vence hoy' : dd === 1 ? 'vence mañana' : 'vence en 2 días';
        const msg = `${nom} ${vence} (${fecha}).${otra > 0 ? ' Te toca $' + otra.toLocaleString('es-MX', { maximumFractionDigits: 2 }) + '.' : ''}${f.creadorNombre ? ' Pago compartido con ' + f.creadorNombre + '.' : ''}`;
        const t = Date.now(), rec = { de: 'Mis Pagos', deNombre: f.creadorNombre || '', deCorreo: f.creadorCorreo || '', msg, t, tipo: 'auto', v: f.vence };
        await d.ref.update({ recordatorio: JSON.stringify(rec), autoT: clave, actualizado: t }, {lastUpdateTime:d.updateTime});   // en Android le llega al sincronizar
        const us = await db.collection('usuarios').where('correo', '==', String(f.otroCorreo).toLowerCase()).limit(1).get();
        const av = us.empty ? null : await db.collection('avisos').doc(us.docs[0].id).get();
        if(!av || !av.exists || !av.data().sub || await mandar(av.ref, av.data().sub, {title:`Recordatorio: ${nom} ${vence}`, body:msg}))
          await d.ref.update({pushT:t});
      } catch { fallos++; }
    } catch { fallos++; }
    const docs = await db.collection('avisos').get();
    for (const doc of docs.docs) try {
      const a = doc.data();
      if (!a.sub || (!prueba && a.diaAvisos === hoyISO)) continue;
      const fallosAntes = fallos;
      let msg = null;
      if (prueba) msg = { title: 'Mis Pagos', body: 'Prueba: los avisos ya funcionan en este iPhone ✓' };
      else {
        // 13.8.4: avisos de corte (el día del corte y al día siguiente, por la mañana)
        try {
          const [hy, hm, hd] = hoyISO.split('-').map(Number);
          const corteEn = (y, m, c) => Math.min(c, new Date(Date.UTC(y, m, 0)).getUTCDate());   // m: 1-12
          const ayer = new Date(Date.UTC(hy, hm - 1, hd - 1)), ay = ayer.getUTCFullYear(), am = ayer.getUTCMonth() + 1, ad = ayer.getUTCDate();
          for (const k of Array.isArray(a.cortes) ? a.cortes : []) {
            if(!k) continue;
            const c = +k.c; if (!Number.isInteger(c) || c < 1 || c > 31 || !k.n) continue;
            const lim = Number.isFinite(dia(k.v)) ? (() => { const [y, m, d] = k.v.split('-').map(Number); return `${d} de ${['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'][m - 1]}`; })() : '';
            if (corteEn(hy, hm, c) === hd)
              await mandar(doc.ref, a.sub, { title: `Hoy es la fecha de corte de ${k.n}`, body: `Es posible que tu banco todavía no lo refleje: normalmente lo procesa en el transcurso del día. Mañana te recordamos actualizar el monto.${lim ? ' Fecha límite: ' + lim + '.' : ''}` });
            else if (corteEn(ay, am, c) === ad)
              await mandar(doc.ref, a.sub, { title: `${k.n} ya hizo su corte`, body: k.a ? 'Pide a quien lo creó que actualice el monto a pagar en Mis Pagos.' : `Abre Mis Pagos y actualiza el monto a pagar${lim ? ' antes del ' + lim : ''}.` });
          }
        } catch { fallos++; }
        const lista = (Array.isArray(a.proximos) ? a.proximos : []).filter(p => p && p.n).map(p => ({ n: p.n, d: dia(p.v) - dia(hoyISO) })).filter(p => p.d <= 3 && p.d >= -3).sort((x, y) => x.d - y.d);
        if (lista.length) msg = lista.length === 1 ? { title: `${lista[0].n} ${cuando(lista[0].d)}`, body: 'Toca para abrir Mis Pagos y marcarlo cuando lo pagues.' }
          : { title: `Tienes ${lista.length} pagos pendientes`, body: lista.map(p => `${p.n} (${cuando(p.d)})`).join(' · ') };
      }
      if(msg) await mandar(doc.ref, a.sub, msg);
      if(!prueba && fallosAntes === fallos && (msg || a.cortes?.length))
        await doc.ref.update({diaAvisos:hoyISO});
    } catch { fallos++; }
    if(!prueba && previos === fallos) await estadoRef.set({diario:hoyISO,t:Date.now()}, {merge:true});
  }
  console.log(`Avisos enviados: ${enviados}`);
  if(fallos){ console.error('::error::Fallos pendientes de reintento: ' + fallos); process.exitCode = 1; }
})().catch(() => { console.error('::error::No se completó el proceso de avisos.'); process.exitCode = 1; });
