-- Version 6 of the logins: the person's name and phone number. Accounts made before this have
-- neither, and are asked for them after their next sign in. Nothing is filled in for them.
ALTER TABLE users ADD COLUMN full_name TEXT;
ALTER TABLE users ADD COLUMN phone TEXT;
-- Several accounts may still have no number, but no two may have the same one.
CREATE UNIQUE INDEX users_phone ON users (phone) WHERE phone IS NOT NULL;
