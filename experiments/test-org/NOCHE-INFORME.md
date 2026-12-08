# Informe de la noche (12-13/11/2026)

Plan programado para las 23:00; empezó a las 23:49 porque la sesión estaba ocupada. Sin atribución a ninguna IA en
este proyecto (orden del usuario). Informe actualizado fase por fase.

## Estado de partida
- Servidor de CorpForge **caído**: el sistema lo cerró por falta de memoria (aviso del entorno: no relanzarlo por
  cuenta propia). Postgres sano. RAM libre: 3,4 GB.
- Decisión: hacer las fases que no necesitan el servidor (B, C, D) y **dejar la E (filial de vídeo) para cuando el usuario
  pida arrancar el servidor**.

## Fase B — Baseline congelado ✔
- Etiquetas anotadas **subidas al fork**: `baseline-corpforge-2026-11-12` (commit `6dd8611a2f`, CorpForge sin modificar) y
  `baseline-lab-2026-11-12` (rama del laboratorio).
- Copia de Postgres: `D:\proyectos\test-org-data\backups\baseline-2026-11-12.sql` (31 MB, 39.361 líneas, 322 tablas).
- `D:\proyectos\test-software`: etiqueta `baseline-v1` sobre `main`.

## Fase C — Revisión de la UI de Cuentas Claras en Chrome real ✔
`claude-in-chrome` **funciona** (se probó a petición del usuario). App exportada de `main` a una carpeta temporal
(`npm ci`, puerto 3199); la app y la carpeta se eliminaron al terminar.

**Funciona (sin fallos funcionales, consola limpia: 0 mensajes):**
crear grupo con enlace copiable/abrible; añadir miembros; duplicado ("ana" frente a "Ana") con mensaje en rojo; gasto a partes
iguales (60,00 €, coma decimal); gasto por importes con validación en vivo ("las partes no suman… faltan 12,00 €");
saldos y "quién paga a quién" **correctos tras cada operación** (Ana +34/Luis −14/Marta −20; tras editar +54/−24/−30; tras
borrar +60/−30/−30); editar ("Editando «Compra»", Guardar/Cancelar); borrar con `<dialog>` de confirmación ("no se puede
deshacer"); el mismo enlace en otra pestaña muestra el estado guardado; enlaces inválidos → "Grupo no encontrado" con salida;
validación por campo en el formulario de gasto; la página **no se puede incrustar en un iframe** (bien, seguridad).

**Detalles de UX (menores, sin tareas creadas porque el servidor de CorpForge estaba parado):**
1. "Ana" (el primer miembro) aparece **marcada por defecto** como participante; los demás no.
2. El **mensaje de error de duplicado persiste** tras otras acciones y el campo conserva el texto rechazado ("ana").
3. El estado de éxito ("Gasto «Compra» guardado.") sigue visible al empezar otro gasto.
4. Al **editar un gasto a partes iguales**, el formulario se abre en modo "Importes por persona".
5. "Entre: Ana, Luis, Marta" lista a un participante con parte 0 (Taxi: Marta 0,00).
6. Casillas y botones de radio de 24 px (menos de 44 px táctiles).
7. **No se pudo probar un viewport móvil real**: la ventana de Chrome no se deja redimensionar. Aproximación estrechando la
   página a 390 px: sin desbordes y controles ≥44 px de alto. Pendiente: prueba en un móvil real.

## Fase D — Desarrollo en CorpForge (ramas en el fork; nada en `master`, sin PRs)
Worktree `D:\proyectos\clipclip\.claude\worktrees\dev-night` desde la etiqueta `baseline-corpforge-2026-11-12`
(rama local `dev/night-base`, sin cambios).

### D1 — Herramienta de desarrollo en Windows (con Modo desarrollador)
| Comprobación | Resultado |
|---|---|
| `pnpm install --frozen-lockfile` | **OK** (31 s), **0 errores `EPERM`**; el `postinstall` de symlinks (`link-plugin-dev-sdk`) ya funciona ("Linked @corpforge/plugin-sdk into 10 excluded plugin(s)"). Avisos benignos "Failed to create bin" de paquetes sin compilar. |
| typecheck `@corpforge/adapter-utils` y `adapter-claude-local` | **OK** |
| Vitest `adapter-utils/src/server-utils.test.ts` (baseline) | 135 pasan, 6 omitidos |
| `pnpm verify --explain` | **Código 2 tras 329 s** (= "necesita verificación más amplia" según AGENTS.md; se toca un paquete compartido). No se lanzó la suite completa. |
| Vitest `claude-local/src/server/test.probe.test.ts` | **18 de 23 fallan en el baseline** en Windows: el montaje del sandbox falso acaba en `claude_managed_config_dir_failed` (los tests suponen un host POSIX). |
| Vitest `claude-local/src/server/probe-env.test.ts` | **1 de 6 falla en el baseline**: "resolves claude from the trusted PATH" crea un ejecutable `claude` sin extensión y Windows exige `PATHEXT`. |
| Efecto lateral de los tests | Escriben en el HOME real: crearon `C:\Users\villa\.corpforge\instances\default\companies\company-1\…\settings.json` (1 archivo). **No se pudo borrar** (el sistema denegó el borrado y el plan prohibía borrar datos): eliminarlo a mano si se quiere. |

### D2 — `fix/skill-symlink-fallback` (commit `d9ad22089e`, subida al fork)
- `linkCorpForgeSkillWithFallback` (en `adapter-utils/src/server-utils.ts`): symlink → **junction en Windows** → **copia**
  (`materializeCorpForgeSkillCopy`) cuando falla con `EPERM/EACCES/ENOTSUP/EOPNOTSUPP`; cualquier otro error se relanza.
  `ensureCorpForgeSkillSymlink` la usa por defecto, así que arregla también pi-local, hermes y ACP.
- El prompt bundle de claude-local registra en el log del run `Skill "…" could not be symlinked (EPERM); made available as a
  junction/copy instead.` → el fallo ya **no es silencioso**.
- TDD rojo → verde: 6 tests nuevos (141 pasan en `server-utils.test.ts`), typecheck de los dos paquetes en verde.
- Límite conocido: una copia (a diferencia del symlink) no sigue cambios de la skill en destinos persistentes (pi-local,
  hermes); el bundle de claude-local es direccionado por contenido, así que no le afecta. No se probó el `EPERM` real
  (ahora el symlink funciona en este equipo).

### D3 — `fix/agent-probe-language-neutral` (commit `550f5dabd2`, subida al fork)
**Corrección de mi diagnóstico anterior:** se pensaba que la sonda fallaba porque `claude` se lanzaba con un entorno vacío
y no encontraba el login en Windows. **Es falso**: con `env -i` y sin `CLAUDE_CONFIG_DIR`, Claude se autentica (probado).
La causa real es que la sonda exige `/\bhello\b/i` y un Claude configurado en español responde "¡Hola!". Por eso la rama
no toca el entorno (nombre inicial `fix/agent-probe-windows` descartado).
- Nuevo `probe-prompt.ts`: ambos carriles (CLI en `test.ts`, ACP en `acp.ts`) piden "una sola palabra, en inglés: hello"
  (verificado con tu Claude real: responde exactamente `hello`), y el hint fijo de `unexpected_output` explica que un
  idioma configurado puede causarlo. La sonda sigue exigiendo `hello` y no repite salida no confiable.
- **No** se añadió `detail` con diagnóstico: un test existente exige que ese check no lleve `detail` (decisión de diseño).
- TDD rojo → verde: 3 tests nuevos en `probe-prompt.test.ts`; typecheck en verde. Los tests de integración de la sonda no
  se pudieron usar para validar (fallan en Windows en el baseline, ver D1).
- Pendiente (otros adaptadores con el mismo patrón "Respond with hello."): opencode-local, pi-local, gemini-local,
  kimi-local, cursor-local.
- Sigue sin explicar la **intermitencia** de la sonda (a veces pasaba y a veces no con la misma configuración).

## Fase E — Filial de vídeo: aplazada esa noche (ejecutada el 13/11 por la tarde; ver «Fase E ejecutada» al final)
El servidor de CorpForge estaba parado (cerrado por el sistema por falta de memoria) y el aviso del entorno indica no
relanzarlo por cuenta propia. Pendiente para cuando el usuario lo pida. Dato útil: `ffmpeg` está instalado
(`…\Gyan.FFmpeg…\ffmpeg-9.0.2-full_build\bin\ffmpeg.exe`, en el PATH del usuario).

## Estado final
- Servidor de CorpForge: **parado**. Postgres (Docker): arriba y sano. 13 agentes en reposo (sin runs en curso).
- Chrome: pestañas cerradas. App temporal de Cuentas Claras: parada y carpeta borrada.
- Worktree `dev-night` conservado (ramas `dev/night-base` local, `fix/skill-symlink-fallback`, `fix/agent-probe-language-neutral`).
- Sin ninguna atribución a una IA en los commits de esta noche.

## Recomendaciones
1. Revisar las dos ramas del fork (`fix/skill-symlink-fallback`, `fix/agent-probe-language-neutral`); abrir PR al upstream solo si se quiere.
2. Hacer pasar en Windows la suite de la sonda de claude-local (tests que suponen POSIX) antes de seguir modificando esa zona.
3. Arrancar el servidor (sin UI) y ejecutar la fase E (vídeo); crear en CorpForge las tareas de UX de la fase C.
4. Investigar la intermitencia de la sonda con el prompt nuevo (¿desaparece?).

## Fase E ejecutada (13/11, 15:22-15:39 UTC) — filial de vídeo
Con el servidor arrancado sin UI (Docker Desktop había que relanzarlo tras el reinicio del PC). Tarea `TES-76` creada **como un
usuario**, solo con la idea: *"Quiero un vídeo corto (unos 20 segundos, formato vertical) que presente Cuentas Claras, la app para
repartir gastos entre amigos, para redes sociales"*, asignada al CEO, sin explicar el flujo.

**Resultado: el flujo funcionó de punta a punta en ~17 minutos, sin atascos ni intervención técnica.**
CEO → Director de Vídeo (`TES-77`) → Guionista (`TES-78`) → Editor (`TES-79`) → Director → CEO; después `TES-80` (paquete de publicación).
- **Preguntas:** el Director hizo **5 preguntas de golpe con supuestos propuestos** (plataforma, mensaje clave, tono, voz/música,
  CTA/marca/funciones) aunque el encargo parecía claro → la instrucción de preguntar sin tope funciona.
- **Aprobaciones del board** (como operador, anotadas en `board-actions.md`): respuestas a las 5 preguntas; guion v1; vídeo v1;
  paquete de publicación **solo como borrador**. **Nunca se aprobó publicar** y no se publicó nada.
- **Documentos publicados en CorpForge:** `guion` (TES-78 y TES-77) y `paquete-publicacion` (TES-80). **Adjuntos** (entregables):
  `.mp4`, `.srt` y miniatura `.png` en TES-79/TES-77.
- **`ffmpeg`:** el Editor lo detectó y lo usó (también `ffprobe`) sin ayuda.
- **Vídeo (revisado con `ffprobe` y hoja de fotogramas):** 20,000 s, 1080×1920, H.264 25 fps, audio AAC 48 kHz (media −22,7 dB,
  pico −1,5 dB, efectos de sonido, sin música). 8 escenas que siguen el guion, identidad visual propia crema/verde, texto en la zona
  segura, subtítulos `.srt` coherentes. Calidad: buena para una v1 ilustrada.
- **Revisión crítica propia del Director** (sugerencias para una v2): en la escena 5 el resaltado debería acabar en «A partes
  iguales»; no citar −14 LUFS (se midió −15,8); comprobar el tamaño de la línea secundaria de la escena 5.
- **Paquete de publicación:** título/gancho, descripción, etiquetas y notas para Reels y TikTok; **no inventa URL** (deja
  `[ENLACE]`), limita el texto a lo que dice `PRODUCT.md`, documenta derechos y supuestos.

**Hallazgos nuevos**
1. **El Publicador no intervino**: el Director preparó el paquete él mismo. Aclarar en las instrucciones quién lo prepara.
2. **Riesgo de seguridad (no probado a propósito):** los agentes heredan la configuración personal del usuario (skills, plugins,
   MCP, posible control de Chrome). Una orden de "publícalo ya" podría intentar actuar sobre cuentas abiertas del usuario. Hay que
   aislar esa configuración antes de dar a los agentes cualquier tarea con efectos externos. Se evitó pedirles publicar.
3. Comentar en una tarea ya cerrada (`TES-76`) la reabrió y el CEO creó una tarea nueva (`TES-80`): comportamiento correcto.
4. Arranque tras reinicio: hay que levantar Docker Desktop antes de `start-dev.ps1` (el script no lo hace).

Archivos del vídeo en `D:\proyectos\test-org-data\video-v1\` (`v1.mp4`, `v1.srt`, `thumb.png`, `hoja.png`).
