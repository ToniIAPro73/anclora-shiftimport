# Auditoría integral — Anclora ShiftImport

**Fecha:** 2026-12-05  
**Rama:** `development`  
**Entorno verificado:** ejecución local con código de `development`, identidad persistente `qa.shiftimport@anclora.test` y organización `ShiftImport — QA Mirror`. La organización de origen se mantuvo de solo lectura.  
**Alcance:** experiencia móvil y visual, accesibilidad, rendimiento, seguridad y arquitectura. Sin promoción a producción.

## Resumen

Se corrigió un desbordamiento real del CTA de importación en móvil, se descargó código de parsers pesados de la ruta inicial y se añadieron cabeceras de seguridad en la configuración de Vercel. Las comprobaciones con datos reales y sintéticos pasaron. El bundle inicial bajó un 31 % en tamaño minificado y un 34 % comprimido, aunque sigue superando el umbral de 500 kB y requiere una segunda fase de división por pantallas.

## Hallazgos y resolución

| Prioridad | Área | Hallazgo y evidencia | Resolución / estado |
|---|---|---|---|
| P2 | UX móvil | A 390 px, el botón de confirmación del modal cortaba el texto de “Confirmar Importación (0 nuevos de 2 filas)”. Esto ocultaba parte de la acción y su contexto. | Corregido: altura mínima de 48 px y salto de línea controlado, conservando el estilo y color del Design System. Reprobado en navegador real a 390×844: todo el rótulo es visible y no hay overflow horizontal del documento. |
| P2 | Rendimiento | El JS principal anterior medía 1.714 kB minificado / 477 kB gzip. ExcelJS, PDF y parsers entraban en la ruta inicial aunque la vista no importase esos formatos. | Corregido parcialmente mediante imports bajo demanda para XLSX, PDF, rasterización VLM y export TRYP, y módulo pequeño compartido para clasificación. El JS inicial quedó en 1.181 kB / 315 kB gzip (−31 % / −34 %). ExcelJS queda en chunk diferido de 938 kB / 271 kB gzip. La ruta inicial aún supera el aviso de Vite (>500 kB minificados): queda pendiente separar más pantallas y modales. |
| P2 | Seguridad | `vercel.json` no declaraba cabeceras defensivas explícitas. | Añadidas `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin` y `Permissions-Policy` que deshabilita cámara, micrófono y geolocalización. El build local valida sintaxis/compilación; las cabeceras servidas en un despliegue no se verificaron porque no se publicó. CSP queda pendiente de una allowlist compatible con el CDN usado por OCR y su validación en preview. |
| P3 | Accesibilidad / verificación | La prueba móvil del planner podía evaluar antes de que terminase de cargar su estado remoto, produciendo un falso negativo intermitente. | Corregida la espera de estado en `a11y-f1.spec.ts`. Reejecución: 3 pruebas pasaron y 1 se omitió por ser exclusiva de escritorio. Axe no encontró violaciones graves o críticas en las superficies evaluadas. |
| P3 | Pruebas | La carga diferida de PDF inicializa PDF.js después del setup de worker del test y reemplazaba la ruta local del worker. | Ajustado el setup del test para fijar el worker de Node después de cargar el parser. Suite focal: 110/110 pruebas pasan. |

## Evidencia de ejecución

- `npm run qa:local:smoke`: **PASS**. La sesión autenticada vio la organización QA Mirror y 62 empleados seudonimizados, estadísticas de 2026, objetivo anual coherente, 2025 vacío y 31 reconciliaciones pendientes. No se modificó ni se consultó con escritura la organización de origen.
- Navegador real (Chromium, sesión QA): calendario con turnos representativos de diciembre de 2026 y vista de planner inspeccionados en escritorio y 390×844. En vistas evaluadas: sin overflow horizontal a nivel documento ni errores JS/solicitudes.
- Importación sintética CSV: el parser identificó 2 filas; el modal mostró el estado “Listo” y el CTA completo en móvil. No se confirmó ni guardó la importación.
- Pruebas focales Vitest: `ImportModal`, `TeamImportModal`, parser de archivos y `AppShell`; **4 archivos y 110 pruebas pasan**.
- Accesibilidad E2E móvil (`a11y-f1.spec.ts`): **3 pasan, 1 omitida** (la prueba omitida cubre únicamente el planner de escritorio). Se comprobaron teclado, foco, nombres accesibles, targets táctiles, árbol accesible y Axe para calendario, menú y barra/hoja del planner.
- `npm run build`: **PASS** (TypeScript + Vite). Se conserva una advertencia de chunk principal grande. La configuración de seguridad de Vercel no se puede validar en runtime local.

Capturas tomadas con la sesión QA y datos representativos:

- [Calendario móvil, 390 px](evidence/shiftimport-integral-2026-12-05/mobile-calendar-390.png)
- [Vista de importación móvil, 390 px](evidence/shiftimport-integral-2026-12-05/mobile-import-preview-390.png)
- [Planner móvil, 390 px](evidence/shiftimport-integral-2026-12-05/mobile-planner-390.png)
- [Calendario escritorio, 1280 px](evidence/shiftimport-integral-2026-12-05/desktop-calendar-1280.png)
- [Planner escritorio, 1280 px](evidence/shiftimport-integral-2026-12-05/desktop-planner-1280.png)

## Seguridad y arquitectura

La revisión de código encontró aislamiento de organización en las rutas de datos examinadas, cookie de sesión `HttpOnly`/`SameSite=Lax` (y `Secure` bajo HTTPS), limitación de intentos de inicio de sesión distribuida, y respuestas de error genéricas. No se detectaron usos de HTML inseguro ni concatenación SQL directa en el alcance revisado. La ingestión se mantiene local-first; el fallback VLM puede enviar páginas del documento a la API, pero el flujo revisado no las persiste. No se ejecutó una prueba de penetración ni una auditoría exhaustiva de todas las rutas.

La aplicación conserva React/Vite, API serverless, parser local y persistencia multi-tenant existentes. Las dependencias pesadas ahora se cargan al entrar en los flujos que las requieren. Los tokens y componentes visuales siguen procediendo de `@anclora/design-system`; el ajuste móvil solo cambia comportamiento de tamaño/ajuste de texto. Como mejora arquitectónica pendiente, dividir el bundle inicial por superficies y revisar el tamaño de fuentes estáticas.

## Pendiente / cobertura no realizada

1. Reducir el chunk inicial de 1.181 kB y revisar los recursos de fuente (cada TTF Inter pesa aproximadamente 343 kB sin comprimir). Es la principal oportunidad de rendimiento restante.
2. Definir CSP con las fuentes estrictamente necesarias para OCR/VLM y verificar todas las cabeceras en una preview; no se hizo despliegue.
3. Revisión en dispositivos físicos iOS/Safari/Android y teclado virtual. La cobertura móvil de esta ejecución usa Chromium emulado.
4. El planner móvil se abrió en su estado vacío; la prueba E2E creó un borrador exclusivamente en QA Mirror para probar la hoja Gestionar. No se recorrió una semana publicada completa en móvil.
5. Node emitió el aviso preventivo de que `sslmode=require` cambiará semántica en futuras versiones de `pg`; ahora se comporta como `verify-full`. Revisar explícitamente el modo TLS antes de actualizar `pg` a v9.

**Producción:** no promovido ni desplegado.
