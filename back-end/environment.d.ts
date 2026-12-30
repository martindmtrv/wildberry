declare global {
  namespace NodeJS {
    interface ProcessEnv {
      // Server
      NODE_ENV: 'development' | 'production' | 'test';
      PORT: string;
      API_VERSION: string;
      
      // Database
      DATABASE_URL: string;
      DATABASE_SSL: string;
      
      // Authentication
      JWT_SECRET: string;
      JWT_REFRESH_SECRET: string;
      JWT_EXPIRES_IN: string;
      JWT_REFRESH_EXPIRES_IN: string;
      
      // Rate Limiting
      RATE_LIMIT_WINDOW: string;
      RATE_LIMIT_MAX_REQUESTS: string;
      
      // Logging
      LOG_LEVEL: 'error' | 'warn' | 'info' | 'debug';
      
      // RevenueCat
      REVENUECAT_API_KEY: string;
      REVENUECAT_WEBHOOK_SECRET: string;

      // Google Play (optional; absent leaves Google support dormant)
      GOOGLE_SERVICE_ACCOUNT_JSON?: string;
      REPORTING_CURRENCY?: string;
      GOOGLE_PUBLISHER_SCOPE?: string;
      /** The service account the Pub/Sub subscription signs push tokens with */
      GOOGLE_PUSH_AUTH_EMAIL?: string;
      /** The audience pushed OIDC tokens carry; read from config, never headers */
      GOOGLE_PUSH_TOKEN_AUDIENCE?: string;
      /** How often the reconciliation sweep runs; unset means manual only */
      GOOGLE_RECONCILE_INTERVAL_MS?: string;
      
      // CORS
      CORS_ORIGIN: string;
      
      // Email
      SMTP_HOST: string;
      SMTP_PORT: string;
      SMTP_USER: string;
      SMTP_PASSWORD: string;
      EMAIL_FROM: string;
      
      // AWS (Optional)
      AWS_ACCESS_KEY_ID?: string;
      AWS_SECRET_ACCESS_KEY?: string;
      AWS_REGION?: string;
      S3_BUCKET?: string;
    }
  }
}

export {};
