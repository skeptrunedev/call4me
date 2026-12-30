-- Texting is available on every active, unshared US local call4me number, including the free one.
-- A number's inbox stays while it remains eligible. Only leaving active/unshared/US local or
-- changing owner or phone number removes it (the number may be transferred in place).
DROP TRIGGER sms_number_changed;
CREATE TRIGGER sms_number_changed AFTER UPDATE OF status, shared, included, account_id, phone_number, country, number_type ON numbers
WHEN NEW.status <> 'active' OR NEW.shared OR NEW.country <> 'US' OR NEW.number_type <> 'local'
  OR OLD.account_id <> NEW.account_id OR OLD.phone_number <> NEW.phone_number
BEGIN
  DELETE FROM sms_inboxes WHERE number_id = NEW.id;
END;
