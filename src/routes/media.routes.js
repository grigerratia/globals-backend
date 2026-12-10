import crypto from 'node:crypto';
import { Router } from 'express';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';

const router = Router();

const ALLOWED_RESOURCE_TYPES = new Set(['image', 'video', 'raw', 'auto']);
const ROOT_FOLDER = 'globals';

function isCloudinaryConfigured() {
  return Boolean(env.cloudinaryCloudName && env.cloudinaryApiKey && env.cloudinaryApiSecret);
}

function signCloudinaryParams(params, apiSecret) {
  const entries = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`);

  const payload = `${entries.join('&')}${apiSecret}`;
  return crypto.createHash('sha1').update(payload).digest('hex');
}

function sanitizeFolder(rawFolder = '') {
  const cleaned = String(rawFolder || '')
    .replace(/\\/g, '/')
    .replace(/\.\./g, '')
    .replace(/[^a-zA-Z0-9/_-]/g, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');

  if (!cleaned) return ROOT_FOLDER;
  if (cleaned === ROOT_FOLDER || cleaned.startsWith(`${ROOT_FOLDER}/`)) {
    return cleaned;
  }
  return `${ROOT_FOLDER}/${cleaned}`;
}

function parseCloudinaryUrl(url) {
  if (typeof url !== 'string' || !url.includes('res.cloudinary.com/')) return null;
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    // Expected: /<cloud_name>/<resource_type>/upload/[transforms...]/[v123456]/<public_id>[.ext]
    if (segments.length < 4) return null;
    const resourceType = segments[1];
    const uploadIdx = segments.indexOf('upload');
    if (uploadIdx === -1 || !['image', 'video', 'raw'].includes(resourceType)) return null;

    let tail = segments.slice(uploadIdx + 1);
    const versionIdx = tail.findIndex((seg) => /^v\d+$/.test(seg));
    if (versionIdx !== -1) {
      tail = tail.slice(versionIdx + 1);
    }
    if (tail.length === 0) return null;

    let publicId = decodeURIComponent(tail.join('/'));
    if (resourceType !== 'raw') {
      publicId = publicId.replace(/\.[^/.]+$/, '');
    }
    return { publicId, resourceType };
  } catch {
    return null;
  }
}

router.post('/sign-upload', requireAuth, (req, res) => {
  if (!isCloudinaryConfigured()) {
    return res.status(503).json({
      error: 'Cloudinary no está configurado en el servidor. Faltan variables de entorno.'
    });
  }

  const folder = sanitizeFolder(req.body?.folder || 'general');
  const requestedType = String(req.body?.resourceType || 'auto').toLowerCase();
  const resourceType = ALLOWED_RESOURCE_TYPES.has(requestedType) ? requestedType : 'auto';
  const timestamp = Math.floor(Date.now() / 1000);

  const signature = signCloudinaryParams(
    { folder, timestamp },
    env.cloudinaryApiSecret
  );

  return res.json({
    cloudName: env.cloudinaryCloudName,
    apiKey: env.cloudinaryApiKey,
    timestamp,
    folder,
    resourceType,
    signature
  });
});

export async function destroyCloudinaryItems(rawItems = []) {
  if (!isCloudinaryConfigured() || !Array.isArray(rawItems) || rawItems.length === 0) {
    return [];
  }

  const normalized = [];
  const seen = new Set();

  for (const item of rawItems.slice(0, 50)) {
    let publicId = item?.publicId || item?.public_id || '';
    let resourceType = String(item?.resourceType || item?.resource_type || '').toLowerCase();

    if (!publicId && (typeof item === 'string' || item?.url || item?.path)) {
      const parsed = parseCloudinaryUrl(typeof item === 'string' ? item : (item.url || item.path));
      if (parsed) {
        publicId = parsed.publicId;
        if (!resourceType) resourceType = parsed.resourceType;
      }
    }

    if (!publicId || !publicId.startsWith(`${ROOT_FOLDER}/`)) continue;
    if (!['image', 'video', 'raw'].includes(resourceType)) {
      resourceType = 'image';
    }

    const dedupKey = `${resourceType}:${publicId}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    normalized.push({ publicId, resourceType });
  }

  const results = [];
  for (const target of normalized) {
    try {
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = signCloudinaryParams(
        {
          invalidate: 'true',
          public_id: target.publicId,
          timestamp
        },
        env.cloudinaryApiSecret
      );

      const form = new URLSearchParams({
        public_id: target.publicId,
        timestamp: String(timestamp),
        api_key: env.cloudinaryApiKey,
        signature,
        invalidate: 'true'
      });

      const response = await fetch(
        `https://api.cloudinary.com/v1_1/${env.cloudinaryCloudName}/${target.resourceType}/destroy`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString()
        }
      );

      const data = await response.json().catch(() => ({}));
      results.push({
        publicId: target.publicId,
        resourceType: target.resourceType,
        result: data?.result || (response.ok ? 'ok' : 'error')
      });
    } catch (err) {
      console.warn('[MEDIA] Error eliminando en Cloudinary:', target.publicId, err.message);
      results.push({
        publicId: target.publicId,
        resourceType: target.resourceType,
        result: 'error'
      });
    }
  }

  return results;
}

router.post('/delete', requireAuth, async (req, res) => {
  if (!isCloudinaryConfigured()) {
    return res.status(503).json({
      error: 'Cloudinary no está configurado en el servidor.'
    });
  }

  const rawItems = Array.isArray(req.body?.items)
    ? req.body.items
    : req.body?.publicId || req.body?.url
      ? [req.body]
      : [];

  if (rawItems.length === 0) {
    return res.json({ ok: true, results: [] });
  }

  const results = await destroyCloudinaryItems(rawItems);
  return res.json({ ok: true, results });
});

export default router;
