-- A code sign-in's attempt (lib/code-sign-in.ts): the SHA-256 of its email, code, address and browser,
-- claimed before the code is spent, then the session cookies it set. The same browser sending the
-- same code again a moment later (an iPhone fills it from Mail and submits, and a tap submits it
-- again) gets those cookies instead of "that code isn't right", which is what the browser showed:
-- one person connecting ChatGPT got it on both tries (Dec 18, 2026). Rows last two minutes, and each
-- code sign-in sweeps the expired ones. The cookies carry a session token the session table holds too.
CREATE TABLE code_sign_ins (
  attempt TEXT PRIMARY KEY,
  set_cookie TEXT,
  expires_at INTEGER NOT NULL
);
