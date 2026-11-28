-- Migration 0051: operational people without access may hold an employee profile.
--
-- 0036 required an employee profile whose person has no user_id to be
-- PENDING_INVITATION; 0039 then required every PENDING_INVITATION person to
-- have exactly one PENDING access invitation. Together they made it impossible
-- for an employee with no login and no invitation to own an employee_profile,
-- so every area assignment (employee_area_periods) for such employees failed at
-- transaction end with P0001. Area assignment is operational and must never require
-- granting access or fabricating invitations.
--
-- This migration replaces only the 0036 person/profile link rule:
--   * a person WITHOUT user_id may back an employee profile when its status is
--     PENDING_INVITATION (invitation outstanding), ACTIVE (operational person,
--     no access) or INACTIVE (access revoked / no longer operational);
--   * SUSPENDED still requires a user (suspension is an access state).
-- The 0039 invitation invariants are untouched: PENDING_INVITATION still needs
-- exactly one PENDING invitation, and a PENDING invitation may still only
-- reference a PENDING_INVITATION person. No data is modified.

CREATE OR REPLACE FUNCTION check_operational_person_link_validity()
RETURNS TRIGGER AS $$
DECLARE
  v_user_id UUID;
  v_status TEXT;
BEGIN
  IF TG_TABLE_NAME = 'employee_profiles' THEN
    SELECT user_id, status
      INTO v_user_id, v_status
      FROM organization_people
     WHERE id = NEW.organization_person_id
       AND organization_id = NEW.organization_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Referenced organization person % does not exist in organization %',
        NEW.organization_person_id, NEW.organization_id;
    END IF;
    IF v_user_id IS NULL AND v_status NOT IN ('PENDING_INVITATION', 'ACTIVE', 'INACTIVE') THEN
      RAISE EXCEPTION 'Employee profile cannot be associated with a person without user_id in status %', v_status;
    END IF;
    RETURN NEW;
  END IF;

  -- organization_people
  IF NEW.user_id IS NULL
     AND NEW.status NOT IN ('PENDING_INVITATION', 'ACTIVE', 'INACTIVE')
     AND EXISTS (
       SELECT 1 FROM employee_profiles ep
        WHERE ep.organization_person_id = NEW.id
          AND ep.organization_id = NEW.organization_id
     ) THEN
    RAISE EXCEPTION 'Organization person without user_id having an employee profile cannot have status %', NEW.status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_check_employee_profile_person_link ON employee_profiles;
CREATE CONSTRAINT TRIGGER trg_check_employee_profile_person_link
  AFTER INSERT OR UPDATE ON employee_profiles
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW
  EXECUTE FUNCTION check_operational_person_link_validity();

DROP TRIGGER IF EXISTS trg_check_organization_person_employee_link ON organization_people;
CREATE CONSTRAINT TRIGGER trg_check_organization_person_employee_link
  AFTER INSERT OR UPDATE ON organization_people
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW
  EXECUTE FUNCTION check_operational_person_link_validity();
