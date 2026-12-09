-- Disposable PostgreSQL CI only. Independent read-only postflight.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL ROLE eternyx_intelligence_quota_owner;
DO $postflight$
BEGIN
 IF (SELECT count(*) FROM eternyx_intelligence_quota.gate)<>1
   OR (SELECT mode FROM eternyx_intelligence_quota.gate WHERE singleton) IS DISTINCT FROM 'dormant'
   OR EXISTS(SELECT FROM eternyx_intelligence_quota.principals)
   OR EXISTS(SELECT FROM eternyx_intelligence_quota.attempts)
   OR EXISTS(SELECT FROM eternyx_intelligence_quota.events)
 THEN RAISE EXCEPTION 'persistent candidate not empty and dormant'; END IF;
END $postflight$;
ROLLBACK;
SELECT 'Independent dormant quota postflight passed' AS result;
