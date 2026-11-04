-- A PERSON'S GITHUB INSTALLATIONS: where they installed the platform's GitHub App — on their own
-- account or an organization's — and so which repositories the assistant may read for them (the
-- installation names them). Written once GitHub says, with the person's own token, that the
-- installation is theirs to use.
CREATE TABLE github_installations (
  via TEXT NOT NULL,
  login TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  -- the account it is installed on (a login or an organization)
  account TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (via, login, installation_id)
);
