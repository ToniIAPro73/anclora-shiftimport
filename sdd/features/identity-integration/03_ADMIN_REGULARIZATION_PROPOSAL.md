# Propuesta de regularización de administradores reales — NO EJECUTADA

Estado: **propuesta pendiente de autorización**. Ningún dato real ha sido modificado. Identificadores abreviados a 8 caracteres; sin correos.

## Diagnóstico (solo lectura)
Hay 2 organizaciones reales y 3 miembros; los 3 carecen de un periodo de rol vigente que coincida con su rol, por lo que **la regla de invitación
(`assertCurrentInvitationActor`) les impide invitar hoy**. Los permisos del resto de la aplicación se leen de `memberships` y no están afectados.

| Org | Usuario | Rol actual | Persona | Periodos de rol hoy | Situación |
|---|---|---|---|---|---|
| ShiftImport (`a4cf0768`) | `3c4af68a` | OWNER | **no existe** | ninguno | falta persona y periodo; miembro desde 2026-10-09 |
| ShiftImport (`a4cf0768`) | `2dae79e8` | ADMIN | ACTIVE | `EMPLOYEE` 2026-10-09 → abierto | rol cambiado EMPLOYEE→ADMIN el 2026-10-15 (auditoría `MEMBER_ROLE_CHANGED`) sin actualizar el periodo |
| Mindata-RIU (`5c32fb43`) | `be01fe62` | OWNER | ACTIVE | ninguno | falta el periodo; miembro desde 2026-11-27 |

Causa raíz: el onboarding, el alta directa de miembros, la importación masiva, el cambio de rol y el traspaso de propiedad escribían solo `memberships`.
Corregido en código (ayudante `api/_lib/access-periods.js`, ver commit); esta propuesta regulariza los datos que ya existían.

## Qué haría (una transacción, idempotente, sin tocar identificadores ni permisos)
Conserva `users.id`, `memberships` (rol, alcance, fechas), `organization_people.id` existentes y empleados. Solo **inserta** una persona y periodos de rol,
y **cierra** un único periodo erróneo.

```sql
BEGIN;
-- 1) ShiftImport / OWNER 3c4af68a…: persona + periodo OWNER desde que es miembro.
INSERT INTO organization_people (organization_id, user_id, status)
SELECT m.organization_id, m.user_id, 'ACTIVE' FROM memberships m
 WHERE m.organization_id = '<ShiftImport org id>' AND m.user_id = '<3c4af68a… user id>'
   AND NOT EXISTS (SELECT 1 FROM organization_people op WHERE op.organization_id = m.organization_id AND op.user_id = m.user_id);
INSERT INTO person_role_periods (organization_id, organization_person_id, role, valid_from, valid_to, source)
SELECT m.organization_id, op.id, 'OWNER', DATE '2026-10-09', NULL, 'REGULARIZATION'
  FROM memberships m JOIN organization_people op ON op.organization_id = m.organization_id AND op.user_id = m.user_id
 WHERE m.organization_id = '<ShiftImport org id>' AND m.user_id = '<3c4af68a… user id>' AND m.role = 'OWNER';

-- 2) ShiftImport / ADMIN 2dae79e8…: cierra el periodo EMPLOYEE el día anterior al cambio y abre ADMIN el 2026-10-15 (fecha de la auditoría).
UPDATE person_role_periods p SET valid_to = DATE '2026-10-14', updated_at = NOW()
  FROM organization_people op
 WHERE p.organization_person_id = op.id AND op.organization_id = '<ShiftImport org id>' AND op.user_id = '<2dae79e8… user id>'
   AND p.role = 'EMPLOYEE' AND p.valid_to IS NULL;
INSERT INTO person_role_periods (organization_id, organization_person_id, role, valid_from, valid_to, source)
SELECT op.organization_id, op.id, 'ADMIN', DATE '2026-10-15', NULL, 'REGULARIZATION'
  FROM organization_people op JOIN memberships m ON m.organization_id = op.organization_id AND m.user_id = op.user_id AND m.role = 'ADMIN'
 WHERE op.organization_id = '<ShiftImport org id>' AND op.user_id = '<2dae79e8… user id>';

-- 3) Mindata-RIU / OWNER be01fe62…: periodo OWNER desde que es miembro (la persona ya existe).
INSERT INTO person_role_periods (organization_id, organization_person_id, role, valid_from, valid_to, source)
SELECT op.organization_id, op.id, 'OWNER', DATE '2026-11-27', NULL, 'REGULARIZATION'
  FROM organization_people op JOIN memberships m ON m.organization_id = op.organization_id AND m.user_id = op.user_id AND m.role = 'OWNER'
 WHERE op.organization_id = '<Mindata-RIU org id>' AND op.user_id = '<be01fe62… user id>';
-- Verificación antes de COMMIT: 3 miembros con persona ACTIVE y periodo vigente coincidente; memberships, users y employees sin cambios.
COMMIT;
```

Salvaguardas del script de ejecución (a escribir solo tras autorización): modo plan por defecto, ids completos resueltos por consulta (no pegados), `ROLLBACK`
si algún recuento difiere (filas insertadas = 3 personas/periodos esperados, filas cerradas = 1, `memberships`/`users`/`employees`/auditoría idénticos),
y salida sin correos. Las exclusiones de solapamiento (`person_role_periods_no_overlap_excl`, `single_owner_overlap_excl`) quedan satisfechas.

## Efecto esperado
- Los 3 miembros podrán usar el flujo de invitación (si su plan es `team`; ambas organizaciones lo son).
- Ningún permiso, rol, id ni dato operativo cambia. Reversible: borrar las filas con `source = 'REGULARIZATION'` y reabrir el periodo `EMPLOYEE` (`valid_to = NULL`).

## Pendiente de decisión
- Autorización para ejecutar. Alternativa más conservadora: ejecutar solo los pasos 1 y 3 (altas) y dejar el 2 (corrección de un periodo existente) para una revisión manual.
