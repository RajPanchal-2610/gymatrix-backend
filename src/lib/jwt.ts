import dotenv from 'dotenv';

dotenv.config();

function resolveJwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (secret) {
    return secret;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Missing required JWT_SECRET environment variable in production');
  }

  console.warn('Warning: JWT_SECRET is not set in .env; using development-only fallback secret.');
  return 'gymatrix_dev_only_jwt_secret_change_in_production';
}

export const JWT_SECRET = resolveJwtSecret();
