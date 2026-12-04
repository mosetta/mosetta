CREATE TABLE site_archive_object_digests (
  bucket TEXT NOT NULL,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (bucket, object_key)
);
