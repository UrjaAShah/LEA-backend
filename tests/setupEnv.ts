// Fixed values so tests never depend on a developer's .env (dotenv does not
// override variables that are already set).
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5433/lea_test';
process.env.JWT_SECRET = 'test-only-secret-that-is-at-least-32-chars';
process.env.JWT_EXPIRES_IN = '24h';
process.env.JWT_REFRESH_EXPIRES_IN = '7d';
process.env.LOG_LEVEL = 'fatal';
