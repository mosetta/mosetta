export const SERVICE_TECHNICAL_RECONCILE_SQL = `DROP TRIGGER service_technical_terminal;
CREATE TRIGGER service_technical_terminal BEFORE UPDATE OF state ON service_technical_attempts
 WHEN OLD.state<>'active' AND NEW.state<>OLD.state AND NOT(
  OLD.state='uncertain' AND NEW.state='completed'
  AND OLD.expires_at_ms<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 ) BEGIN SELECT RAISE(ABORT,'Technical intent cannot restart'); END;

DROP TRIGGER service_technical_publisher_terminal;
CREATE TRIGGER service_technical_publisher_terminal BEFORE UPDATE OF publisher_state ON service_technical_attempts
 WHEN NEW.publisher_state<>OLD.publisher_state AND NOT(
  (OLD.publisher_state='none' AND NEW.publisher_state='claimed') OR
  (OLD.publisher_state='claimed' AND NEW.publisher_state IN('completed','uncertain')) OR
  (OLD.publisher_state='uncertain' AND NEW.publisher_state='completed'
   AND OLD.expires_at_ms<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))
 ) BEGIN SELECT RAISE(ABORT,'Technical publisher claim cannot restart'); END;
`;
