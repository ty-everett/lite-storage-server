-- Application-owned schema only. Run separately from request processing.
-- The serving account needs SELECT and INSERT on this table, no DDL.
CREATE TABLE cdn_objects (
  object_id VARCHAR(22) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  attempt CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  byte_count BIGINT UNSIGNED NOT NULL,
  modified_ms BIGINT UNSIGNED NOT NULL
) ENGINE=InnoDB;
