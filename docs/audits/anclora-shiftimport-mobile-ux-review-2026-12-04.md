# Anclora ShiftImport — revisión UX móvil

**Fecha:** 2026-12-04 · **Estado:** PASS_WITH_GAPS · **Superficie:** aplicación web, `/app` · **Entorno observado:** build local Vite (`LOCAL_BUILD`)

## Resumen ejecutivo

El calendario responde bien en 390 × 844 y 320 × 720: conserva el mes completo, los días son seleccionables y la agenda del día muestra su acción principal. La fricción más seria aparece al abrir **Importar cuadrante**: el diálogo conserva contenido de escritorio y se desborda horizontalmente en ambos tamaños. En 320 px su contenido interno alcanza 599 px; a 390 px, el botón fijo inferior contiene 583 px de texto en 336 px disponibles. Se recortan controles y la acción queda ilegible.

La corrección debe mantener la identidad actual de ShiftImport —superficie navy, acento verde y acción primaria dorada— y resolver la composición con los patrones de diálogo, formulario y carga de archivos del Design System. No hace falta una nueva gramática visual.

## Alcance y método

Revisé el primer acceso invitado, el calendario y el estado inicial del importador en Chromium, en 390 × 844 y 320 × 720. Contrasté los hallazgos con los contratos locales de modal y marca y con los patrones del Design System. La app estaba en modo invitado; no inicié sesión, no elegí ni procesé archivos y no confirmé cambios. Las capturas son de `LOCAL_BUILD`: no prueban el despliegue actual.

La herramienta axe 4.12.1 no registró violaciones confirmadas en la pantalla examinada; dejó 3 comprobaciones incompletas, incluida la comprobación de contraste sobre fondos con gradientes. Esto no equivale a certificar accesibilidad.

## Hallazgos

### M-01 — El diálogo de importación recorta controles y la acción inferior

**Severidad:** Alta · **Prioridad:** P1 · **Tipo:** responsive / modal · **Evidencia:** navegador, `LOCAL_BUILD`.

A 390 px, el diálogo mide 368 px pero su contenido interno requiere 599 px. El botón inferior mide 336 px y su texto requiere 583 px. A 320 px, un título y el botón «Nueva Importación» se pisan; las dos filas de campos siguen en dos columnas pese a que el contrato de formularios del Design System las hace colapsar a una por debajo de 760 px; los campos pierden espacio y tanto el aviso como el botón fijo quedan truncados. La página no crea overflow global, así que el usuario no puede recuperar lo que el propio diálogo recorta con un desplazamiento horizontal de la pantalla.

Esto dificulta completar el flujo principal justo donde la persona debe elegir el archivo y entender si podrá guardar la importación.

**Recomendación:** adaptar el diálogo a una composición móvil de una columna, con `min-width: 0` en sus hijos y un área de contenido vertical desplazable. Mantener el cierre y la acción primaria visibles como exige `MODAL_CONTRACT`; acortar el texto del botón y mover la explicación completa a una región legible junto al estado. Usar las primitives de diálogo/formulario y el patrón `file-upload` ya disponibles en el Design System, conservando el puente local de tokens.

**No romper:** orden seguro de selección, revisión y confirmación; vista previa invitada; claridad sobre la persistencia; jerarquía entre acción primaria y secundaria.

![Importador a 390 × 844: el CTA inferior queda truncado](anclora-shiftimport-mobile-ux-review-2026-12-04-assets/import-390x844.png)

![Importador a 320 × 720: cabecera y contenido se pisan o recortan](anclora-shiftimport-mobile-ux-review-2026-12-04-assets/import-320x720.png)

### M-02 — La restricción de guardado para invitados no ofrece un siguiente paso accionable

**Severidad:** Media · **Prioridad:** P2 · **Tipo:** permisos / feedback · **Evidencia:** navegador, `LOCAL_BUILD`.

En modo invitado, la vista permite preparar una importación, pero muestra el mismo requisito de inicio de sesión en un aviso y en un botón dorado deshabilitado: «Inicia sesión para importar. Esta vista previa no se guardará como turnos». El aviso explica el límite, pero el control no permite iniciar sesión ni guía a la persona para continuar; en móvil el texto del botón además se corta (M-01). No procesé un fichero, por lo que este hallazgo corresponde al estado inicial observado, no a una preview lista.

**Recomendación:** mantener el límite de permisos y convertir el siguiente paso en una acción explícita, por ejemplo «Iniciar sesión para guardar». Si la sesión interrumpe el flujo, indicar si la vista previa se conserva y cómo volver a ella. Evitar duplicar el mismo párrafo dentro de un botón deshabilitado.

**No romper:** no guardar turnos en silencio ni sugerir que el invitado ya persistió sus datos; preservar el contexto y la privacidad del documento.

### M-03 — Los controles compactos del calendario son pequeños para pulsación táctil

**Severidad:** Media · **Prioridad:** P2 · **Tipo:** responsive / accesibilidad · **Evidencia:** navegador a 320 × 720 y tokens del Design System.

Los controles de estadísticas (36 × 32 px), actualizar (32 × 32 px) y anterior/siguiente de mes (30 × 33 px) quedan por debajo de los 44 px del token semántico canónico `--action-min-height`. La navegación mensual es una tarea recurrente y sus flechas son fáciles de errar con el dedo.

**Recomendación:** ampliar la superficie pulsable a 44 × 44 px mediante el área de hit-test y el espaciado, manteniendo el tamaño visual de los iconos y el equilibrio de la barra. Los controles ya ofrecen nombres accesibles; conservarlos.

**No romper:** la cuadrícula mensual completa, el rótulo del mes y el orden visual compacto de los controles.

## Lo que funciona y criterio de Design System

- La cuadrícula y la agenda del día caben en ambos anchos probados; el día seleccionado y «Añadir» se distinguen con claridad.
- El menú móvil concentra la navegación secundaria y los controles mantienen nombres accesibles.
- Se conserva el lenguaje premium sobrio de ShiftImport. El arreglo debe reutilizar las bases aprobadas para diálogo, campos, botones y `file-upload`, además de los tokens locales alineados con Anclora; no introducir otra paleta, nuevos estilos de modal ni controles solo decorativos.

![Calendario a 390 × 844](anclora-shiftimport-mobile-ux-review-2026-12-04-assets/calendar-390x844.png)

![Calendario a 320 × 720](anclora-shiftimport-mobile-ux-review-2026-12-04-assets/calendar-320x720.png)

## Orden recomendado

1. **M-01:** corregir la composición móvil del diálogo y recuperar lectura completa de sus controles y acción inferior.
2. **M-02:** ofrecer una continuación accionable para el requisito de sesión, sin relajar el modelo de permisos.
3. **M-03:** ampliar las áreas táctiles de la barra del calendario según el token canónico.

## Cobertura y límites

- **Cubierto:** invitado, primer acceso, navegación móvil, calendario y formulario inicial de importación; 320 × 720 y 390 × 844; tema oscuro.
- **No cubierto:** autenticación, roles/organizaciones, procesamiento y revisión de un fichero, confirmación real, móvil horizontal, tema claro, lector de pantalla y entorno desplegado.
- **Evidencia adicional:** auditoría estática de UX ejecutada con runtime 1.4.0; la clasificación de superficie por código no detectó `/app`, así que la clasificación final se basa en el shell observado en navegador. E2E/QA de autenticación no se ejecutó ni se usaron identidades personales.
