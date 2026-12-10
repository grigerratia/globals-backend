import 'dotenv/config';

const required = ['SUPABASE_URL', 'SUPABASE_KEY'];
for (const key of required) {
  if (!process.env[key]) {
    throw new Error(`[CONFIG] Falta la variable de entorno obligatoria: ${key}`);
  }
}

const parseList = (value, fallback = []) => {
  if (!value) return fallback;
  return value.split(',').map(v => v.trim()).filter(Boolean);
};

export const env = {
  port: Number(process.env.PORT) || 3000,
  enableWhatsApp: process.env.ENABLE_WHATSAPP !== 'false',
  supabaseUrl: process.env.SUPABASE_URL,
  supabaseKey: process.env.SUPABASE_KEY,
  firebaseServiceAccount: process.env.FIREBASE_SERVICE_ACCOUNT || '',
  renderUrl: process.env.RENDER_EXTERNAL_URL || process.env.RENDER_SERVICE_URL || '',
  allowedOrigins: parseList(process.env.ALLOWED_ORIGINS, [
    'http://localhost:5173',
    'http://localhost:4173',
    'https://globals-pwa.vercel.app'
  ]),
  geminiKeys: [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3
  ].filter(Boolean),
  groqApiKey: process.env.GROQ_API_KEY || '',
  cohereApiKey: process.env.COHERE_API_KEY || '',
  geminiModels: parseList(process.env.GEMINI_MODELS, [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-flash-lite-latest',
    'gemini-3.8-flash'
  ]),
  groqModels: parseList(process.env.GROQ_MODELS, [
    'llama-3.1-8b-instant',
    'llama-3.3-70b-versatile'
  ]),
  cohereModels: parseList(process.env.COHERE_MODELS, [
    'command-a-03-2025',
    'command-r-08-2024',
    'command-r7b-12-2024'
  ]),
  cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
  cloudinaryApiKey: process.env.CLOUDINARY_API_KEY || '',
  cloudinaryApiSecret: process.env.CLOUDINARY_API_SECRET || ''
};
