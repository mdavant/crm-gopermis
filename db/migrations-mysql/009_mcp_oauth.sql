-- Connexions OAuth ChatGPT, indépendantes des jetons personnels Claude.
CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
  code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  client_id VARCHAR(200) NOT NULL,
  redirect_uri VARCHAR(2048) NOT NULL,
  resource VARCHAR(2048) NOT NULL,
  code_challenge CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  scope ENUM('read', 'write') NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  KEY idx_mcp_codes_expiry (expires_at),
  CONSTRAINT fk_mcp_codes_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS mcp_oauth_grants (
  token_id CHAR(36) NOT NULL PRIMARY KEY,
  client_id VARCHAR(200) NOT NULL,
  resource VARCHAR(2048) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  CONSTRAINT fk_mcp_grants_token FOREIGN KEY (token_id) REFERENCES api_tokens(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Conserver les anciens hash jusqu'à expiration permet de détecter leur réutilisation.
CREATE TABLE IF NOT EXISTS mcp_oauth_refresh_tokens (
  token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  token_id CHAR(36) NOT NULL,
  used_at DATETIME(3) NULL,
  KEY idx_mcp_refresh_grant (token_id),
  CONSTRAINT fk_mcp_refresh_grant FOREIGN KEY (token_id) REFERENCES mcp_oauth_grants(token_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
