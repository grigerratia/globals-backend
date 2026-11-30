import fs from 'node:fs';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { env } from './env.js';

let messaging = null;

try {
  let serviceAccount = null;

  if (env.firebaseServiceAccount) {
    const decoded = Buffer.from(env.firebaseServiceAccount, 'base64').toString('utf8');
    serviceAccount = JSON.parse(decoded);
  } else if (fs.existsSync('./firebase-service-account.json')) {
    serviceAccount = JSON.parse(fs.readFileSync('./firebase-service-account.json', 'utf8'));
  }

  if (serviceAccount && serviceAccount.project_id) {
    if (getApps().length === 0) {
      initializeApp({ credential: cert(serviceAccount) });
    }
    messaging = getMessaging();
    console.log('[FIREBASE] Admin SDK inicializado correctamente.');
  } else {
    console.warn('[FIREBASE] Credenciales no encontradas. Push notifications desactivadas.');
  }
} catch (err) {
  console.error('[FIREBASE] Error inicializando Admin SDK:', err.message);
}

export { messaging };
