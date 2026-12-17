import express from 'express';
import cors from 'cors';
import { env } from './src/config/env.js';
import { supabase } from './src/config/supabase.js';
import systemRoutes from './src/routes/system.routes.js';
import adminRoutes from './src/routes/admin.routes.js';
import aiRoutes from './src/routes/ai.routes.js';
import mediaRoutes from './src/routes/media.routes.js';
import { connectToWhatsApp, closeWhatsAppGracefully, registerWhatsAppHandler } from './src/services/whatsapp.js';
import { handleIncomingWhatsAppMessage } from './src/bot/whatsappBot.js';
import { startRealtimeListeners } from './src/realtime/listeners.js';
import { startCronJobs } from './src/jobs/crons.js';

process.on('uncaughtException', (err) => {
  console.error('[CRITICAL] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[CRITICAL] Unhandled Rejection:', reason);
});

const app = express();

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || env.allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error(`Origen bloqueado por CORS: ${origin}`));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '10mb' }));

app.use('/', systemRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/media', mediaRoutes);

app.use((err, _req, res, _next) => {
  if (err.message?.startsWith('Origen bloqueado por CORS')) {
    return res.status(403).json({ error: err.message });
  }
  console.error('[EXPRESS ERROR]', err.message);
  return res.status(500).json({ error: 'Error interno del servidor.' });
});

async function ensureDefaultColumn() {
  try {
    const { data, error } = await supabase
      .from('columnas')
      .select('nombre, orden')
      .eq('nombre', 'Sin Asignar')
      .maybeSingle();

    if (!error && !data) {
      const { error: insErr } = await supabase
        .from('columnas')
        .insert([{ nombre: 'Sin Asignar', orden: 0, dias_defecto: 7 }]);
      if (!insErr) {
        console.log('[DB] Columna fija "Sin Asignar" creada (orden 0).');
      } else if (insErr.code !== '23505') {
        console.warn('[DB] No se pudo crear columna "Sin Asignar":', insErr.message);
      }
    } else if (!error && data && data.orden !== 0) {
      await supabase.from('columnas').update({ orden: 0 }).eq('nombre', 'Sin Asignar');
    }
  } catch (err) {
    console.warn('[DB] Error verificando columna "Sin Asignar":', err.message);
  }
}

const server = app.listen(env.port, async () => {
  console.log(`[SERVER] Global's Backend escuchando en puerto ${env.port}`);

  await ensureDefaultColumn();
  startRealtimeListeners();
  startCronJobs();

  registerWhatsAppHandler(handleIncomingWhatsAppMessage);

  if (env.enableWhatsApp) {
    connectToWhatsApp(handleIncomingWhatsAppMessage);
  } else {
    console.log('[WHATSAPP] Desactivado en local (ENABLE_WHATSAPP=false) para no interferir con producción.');
  }

  if (env.renderUrl) {
    setInterval(async () => {
      try {
        const res = await fetch(`${env.renderUrl}/health`);
        console.log(`[KEEP-ALIVE] Ping: ${res.status}`);
      } catch (err) {
        console.error('[KEEP-ALIVE] Error:', err.message);
      }
    }, 14 * 60 * 1000);
  }

  // Monitor silencioso de RAM: solo avisa en logs si RSS supera 380 MB
  setInterval(() => {
    const mem = process.memoryUsage();
    const rssMb = Math.round(mem.rss / 1024 / 1024);
    if (rssMb >= 380) {
      const heapMb = Math.round(mem.heapUsed / 1024 / 1024);
      console.warn(`[MEMORY WARN] RSS=${rssMb}MB heapUsed=${heapMb}MB`);
    }
  }, 5 * 60 * 1000).unref();
});

async function handleShutdown(signal) {
  console.log(`\n[SERVER] Recibida señal ${signal}. Guardando sesión de WhatsApp...`);
  server.close();
  await closeWhatsAppGracefully();
  process.exit(0);
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));