// S04 backup worker: settings. Standalone (never imported by the API). Values are NEVER logged.
//
// BACKUP_ALLOW_PRODUCTION: the worker refuses the LIVE database unless this is exactly "yes".
// Only the owner may ever set it, in the production secret store, with written authorization.

export const LIVE_REF = 'jvccvdxfilzlncbgiplk';
export const STAGING_REF = 'eqhnaarawjbnjikajfpz';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const req = (env, name) => {
  const v = (env[name] ?? '').trim();
  if (!v) throw new ConfigError(`${name} is not set`);
  return v;
};

/** A short non-secret label for the database (never the URL). */
export function databaseLabel(url) {
  if (url.includes(LIVE_REF)) return 'production';
  if (url.includes(STAGING_REF)) return 'staging';
  return 'other';
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ needDrive?: boolean }} [opts]
 */
export function loadConfig(env = process.env, opts = {}) {
  const needDrive = opts.needDrive !== false;
  if ((env.BACKUP_ENABLED ?? '').trim() !== 'true') throw new ConfigError('BACKUP_ENABLED is not "true": nothing to do');
  const databaseUrl = req(env, 'BACKUP_DATABASE_URL');
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new ConfigError('BACKUP_DATABASE_URL must be a postgres:// connection string');
  if (databaseUrl.includes(LIVE_REF) && (env.BACKUP_ALLOW_PRODUCTION ?? '').trim() !== 'yes') {
    throw new ConfigError('Refusing the production database: BACKUP_ALLOW_PRODUCTION is not "yes" (owner authorization required)');
  }
  const recipient = req(env, 'BACKUP_AGE_RECIPIENT');
  if (!/^age1[0-9a-z]{58}$/.test(recipient)) throw new ConfigError('BACKUP_AGE_RECIPIENT is not an age public key (age1...)');
  const retentionDays = Number(env.BACKUP_RETENTION_DAYS ?? '30');
  if (!Number.isInteger(retentionDays) || retentionDays < 7 || retentionDays > 365) {
    throw new ConfigError('BACKUP_RETENTION_DAYS must be a whole number from 7 to 365');
  }
  const label = (env.BACKUP_PROJECT_LABEL ?? 'ESS-PYS').trim();
  if (!/^[A-Za-z0-9-]{2,20}$/.test(label)) throw new ConfigError('BACKUP_PROJECT_LABEL must be 2-20 letters, digits or dashes');
  const drive = needDrive
    ? {
        clientId: req(env, 'BACKUP_GOOGLE_CLIENT_ID'),
        clientSecret: req(env, 'BACKUP_GOOGLE_CLIENT_SECRET'),
        refreshToken: req(env, 'BACKUP_GOOGLE_REFRESH_TOKEN'),
        folderId: req(env, 'BACKUP_GOOGLE_FOLDER_ID'),
      }
    : null;
  return {
    databaseUrl,
    databaseLabel: databaseLabel(databaseUrl),
    recipient,
    retentionDays,
    label,
    pgDump: (env.BACKUP_PG_DUMP ?? 'pg_dump').trim() || 'pg_dump',
    drive,
    notify: {
      to: (env.BACKUP_NOTIFICATION_EMAIL ?? '').trim() || null,
      gmailUser: (env.GMAIL_USER ?? '').trim() || null,
      gmailPassword: (env.GMAIL_APP_PASSWORD ?? '').replace(/\s+/g, '') || null,
    },
  };
}
