-- Apply out of band before starting replicas. No wallet or object tables here.
-- Match Toolbox session, initial-message and payment replay scopes exactly.
CREATE TABLE IF NOT EXISTS auth_sessions (
  sessionNonce VARCHAR(64) NOT NULL,
  peerNonce VARCHAR(64) NULL,
  peerIdentityKey VARCHAR(130) NULL,
  isAuthenticated BOOLEAN NOT NULL,
  lastUpdate BIGINT NOT NULL,
  certificatesRequired BOOLEAN NULL,
  certificatesValidated BOOLEAN NULL,
  expiresAt BIGINT NOT NULL,
  PRIMARY KEY (sessionNonce),
  KEY idx_auth_sessions_identity_updated (peerIdentityKey, lastUpdate),
  KEY idx_auth_sessions_expires (expiresAt)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS auth_message_nonces (
  sessionNonce VARCHAR(130) NOT NULL,
  messageNonce VARCHAR(64) NOT NULL,
  expiresAt BIGINT NOT NULL,
  PRIMARY KEY (sessionNonce, messageNonce),
  KEY idx_auth_message_nonces_expires (expiresAt)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE IF NOT EXISTS payment_replays (
  transactionId VARCHAR(64) NOT NULL,
  createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expiresAt TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (transactionId),
  KEY idx_payment_replays_expires (expiresAt)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

-- Pin each authenticated price challenge across replicas and provider changes.
CREATE TABLE IF NOT EXISTS storage_price_quotes (
  quoteKey CHAR(64) NOT NULL,
  satoshis BIGINT NOT NULL,
  expiresAt BIGINT NOT NULL,
  PRIMARY KEY (quoteKey),
  KEY idx_storage_price_quotes_expires (expiresAt)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;
