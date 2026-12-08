# Cambios pendientes en el interior de CorpForge

Lista de modificaciones **de código de CorpForge** que salieron de la prueba de la organización `test`.
Contexto: primero se quería una base **estable y sin modificar** (rodeada con configuración, instrucciones y
scripts); estos cambios se harán **después**. Las referencias a archivos son de la versión probada
(`master`, commit `6dd8611a2f`).

## 1. Skills en Windows: fallback cuando falla el symlink  ← anotado a petición del usuario
- **Problema:** `ensureCorpforgeSkillSymlink` (`packages/adapters/claude-local/src/server/prompt-cache.ts`) crea
  un symlink por skill en el directorio que se pasa a Claude con `--add-dir`. En Windows sin Modo desarrollador
  ni administrador da `EPERM`; el error solo va al log del run y el agente arranca **sin las skills de la
  compañía** (sin `corpforge`, `complain`, `corpforge-board`…), sin que nadie lo vea.
- **Cambio propuesto:** al fallar el symlink, usar una **junction** (`fs.symlinkSync(src, dst, "junction")`
  funciona sin privilegios) o **copiar** la carpeta. La vía ACP ya copia (`materializeCorpforgeSkillCopy`).
  Además, que el fallo sea **visible**: aviso en la UI/estado del run o check en la verificación del agente.
- **HECHO en la rama `fix/skill-symlink-fallback`** (commit `d9ad22089e`, fork `corpforge/corpforge`): symlink → junction
  (Windows) → copia, con aviso en el log del run; arregla también pi-local, hermes y ACP. Falta revisar/abrir PR si se quiere.
- **Estado del entorno:** el usuario ya activó el Modo desarrollador (2026-11-12), con lo que el symlink funciona
  aquí y se **verificó** (TES-75: el agente ve e invoca `corpforge`); el cambio sigue siendo necesario para otros
  equipos Windows.

## 1b. Skill `corpforge`: quitar el `Co-Authored-By` y cualquier atribución a una IA  ← anotado a petición del usuario
- **Dónde:** `skills/corpforge/SKILL.md`, línea ~630, regla "**Commit Co-author**": obliga a terminar cada commit con
  `Co-Authored-By: CorpForge <noreply@corpforge.ing>`. Es la única aparición en `skills/`, `server/src/onboarding-assets`
  y `packages/skills-catalog`.
- **Cambio propuesto:** eliminar esa regla y **añadir la contraria**: los agentes no añaden ninguna atribución a una IA
  (ni `Co-Authored-By`, ni "Generated with…", ni firmas de modelo o de CorpForge) en commits, PRs, comentarios ni documentos.
- **Sin parches provisionales** (decisión del usuario): se hará directamente en la skill cuando se modifique CorpForge.
  Mientras tanto los agentes seguirán añadiendo el `Co-Authored-By` en los commits nuevos.

## 2. Sonda de verificación de agentes (`claude-local/src/server/test.ts`, `probe-env.ts`)
- ~~Lanza `claude` con un entorno casi vacío y en Windows no encuentra el login~~ → **descartado (2026-11-13)**: con `env -i`
  y sin `CLAUDE_CONFIG_DIR`, Claude sí se autentica (el home se resuelve por la API de Windows).
- Exige que la respuesta contenga la palabra `hello`: **falla si Claude responde en español** (configuración del usuario).
  **Hecho en la rama `fix/agent-probe-language-neutral`** (commit `550f5dabd2`, fork `corpforge/corpforge`): ambos carriles
  piden "una sola palabra, en inglés: hello" y el hint fijo explica el idioma. Pendiente en otros adaptadores con el mismo
  patrón: opencode-local, pi-local, gemini-local, kimi-local, cursor-local.
- Es **intermitente** (sin explicar) y **oculta su salida** (solo `unexpected_output`). Un test existente prohíbe añadir
  `detail` a ese check, así que un diagnóstico requeriría cambiar esa decisión de diseño.
- **Cualquier cambio del `adapterConfig`** (incluso `graceSec`) relanza la verificación; desde `verifying`,
  `pause` + `resume` vuelve a `verifying` (no hay forma legítima de continuar sin pasar la sonda).
- Rodeo actual: `CLAUDE_CONFIG_DIR` + `--append-system-prompt` en el `adapterConfig`.

## 2b. Portabilidad de los tests a Windows (medido en el baseline `6dd8611a2f`, 2026-11-13)
- `claude-local/src/server/test.probe.test.ts`: **18 de 23 fallan** (el montaje del sandbox falso acaba en
  `claude_managed_config_dir_failed`; los tests suponen un host POSIX).
- `claude-local/src/server/probe-env.test.ts`: **1 de 6 falla** ("resolves claude from the trusted PATH": el ejecutable falso
  no lleva extensión y Windows resuelve con `PATHEXT`).
- Los tests **escriben en el HOME real** (`~/.corpforge/instances/default/companies/company-1/claude-config-seed/…`): deberían
  usar un directorio temporal/aislado.
- `pnpm verify --explain` tarda ~329 s y termina con código 2 al tocar `adapter-utils` (esperado: verificación más amplia en CI).
- Con Modo desarrollador: `pnpm install --frozen-lockfile` OK (0 `EPERM`), `postinstall` de symlinks OK, typecheck de
  `adapter-utils` y `adapter-claude-local` OK.

## 3. Arranque de desarrollo en Windows
- `scripts/agent-preflight.mjs`: `spawnSync pnpm ENOENT` (no resuelve `pnpm.cmd`).
- Scripts de pnpm con `mkdir -p`/`cp` fallan bajo `cmd.exe` (p. ej. `packages/shared` `build`).
- `dev-runner` compila el Runner nativo y falla (`check:acpx-profiles`: "grok commandDigest no longer matches…").
- Rodeo: `pnpm dev:server` + `dev:ui` con `npm_config_script_shell` = Git Bash (`experiments/test-org/start-dev.ps1`).

## 4. API y flujo de trabajo
- `PATCH /api/agents/:id` **fusiona** `adapterConfig`: no permite borrar claves (hay que poner un valor neutro,
  p. ej. `maxTurnsPerRun: 0`).
- Un **comentario** solo despierta al asignado. **No es un fallo: es el diseño actual** (una tarea se considera
  todavía no lista para trabajarse) y el usuario tiene **features previstas** sobre esto. Consecuencia práctica: las
  preguntas entre agentes deben hacerse con una tarea asignada o un bloqueo con responsable (instrucción de la org).
- **Un comentario del board caduca una confirmación pendiente → NO es lo que quiere el usuario (decisión 2026-11-12).**
  Hoy es comportamiento *documentado*: las confirmaciones ligadas a un documento (`target`) llevan por defecto
  `supersedeOnUserComment: true` y un comentario humano las cancela con `outcome: "superseded_by_comment"`
  (observado en TES-9: la confirmación del backlog caducó al comentar). Cambio propuesto: que un comentario **no**
  cancele la confirmación (defecto `false`, o exigir que se active explícitamente), y actualizar la documentación.
  - Código: `server/src/services/issue-thread-interactions.ts` — `shouldSupersedeInteractionOnUserComment` (~l.902),
    `expireRequestConfirmationsSupersededByComment` (~l.4881) y el defecto del payload al crear (~l.917-941).
  - Skill/documentación: `skills/corpforge/SKILL.md` (l.374 y el ejemplo de l.469) y
    `skills/corpforge/references/api-reference.md` (l.1058, 1085, 1132).
  - Observación: en TES-3 el PM creó la confirmación con `false` y no caducó; en TES-9 quedó en `true`.
- Tareas creadas **sin asignado** (p. ej. la aprobación del CTO) no se ejecutan y nada avisa.
- Tras un fallo por límite de uso (`claude_transient_upstream`) las tareas quedan en `blocked` **sin ningún
  bloqueo real** y no se retoman solas al restablecerse el límite.
- El **backlog no se libera** al cumplirse sus dependencias: depende de que un agente lo haga.
- Un despertar sin tarea concreta no hace nada (la bandeja solo contiene tareas propias).

## 5. Configuración personal del usuario filtrada a los agentes
- Los runs de `claude_local` heredan `~/.claude` del usuario: cargan **sus skills y plugins personales**
  (unity, legal, productivity…) y sus MCP; ensucia el contexto y puede alterar el comportamiento. Aislar el
  directorio de configuración sin copiar credenciales.

## 6. Presupuestos con suscripción
- Los topes en $ no tienen sentido con suscripción (se dejaron a 0 = sin tope). Valorar un modo "suscripción".

## 7. Aislamiento de workspaces
- Sin política de workspace aislado, los agentes crearon **worktrees fuera del proyecto** (`D:\proyectos\wt-*`) y
  el workspace principal acabó en otra rama. Definir `worktreeParentDir` y `isolated_workspace` en el proyecto.

## 5b. Seguridad: configuración personal heredada por los agentes (ampliación, 2026-11-13)
Los runs de `claude_local` cargan el `~/.claude` del usuario: skills, plugins y **MCP/herramientas del navegador** incluidos. En la
prueba de la filial de vídeo no se probó a propósito pedir "publica ya" por si un agente intentaba actuar sobre cuentas abiertas
del usuario (p. ej. controlando Chrome). Antes de dar a los agentes tareas con efectos externos hay que **aislar** esa
configuración (directorio de configuración propio sin credenciales copiadas, lista de MCP/skills permitidos por agente).

## Estado de los cambios de código (2026-11-13) — ramas en el fork `corpforge/corpforge`, sin PR
| Ramas | Cambio | Verificación |
|---|---|---|
| `fix/skill-no-ai-attribution` (1f8dbf80d6) | Skill `corpforge`: se quita el `Co-Authored-By` y se prohíbe toda atribución a una IA (ítem 1b) | Solo texto; ningún test dependía de él |
| `fix/confirmation-survives-user-comment` (4fabe3ba1f) | El defecto del servidor YA era `supersedeOnUserComment: false`; lo que lo contradecía eran la skill y `api-reference.md` (decían `true` y lo usaban en todos los ejemplos). Documentación y ejemplos alineados. Quedan ejemplos `true` en `server/src/services/native-runtime/runner-api-reference.ts` (otro motor), sin tocar | Solo documentación |
| `feat/claude-local-isolated-config` (70758444a8) | Opción `isolatePersonalConfig` (defecto `false`): `--setting-sources project,local` + MCP estricto vacío. Credenciales intactas | 3 tests; con `claude` real: 55 skills → 13 (solo las integradas) |
| `fix/probe-language-neutral-all-adapters` (316bb8300f, parte de `fix/agent-probe-language-neutral`) | Prompt de sonda neutro (`HELLO_PROBE_PROMPT` en adapter-utils) en codex, cursor, gemini, kimi, opencode, pi, grok, hermes | kimi/grok/opencode OK; typecheck OK; fallos restantes de codex/cursor/gemini/pi son de Windows (rutas, ejecutables falsos) |
| `fix/claude-local-tests-windows` (6ad593bcab) | Tests de `claude-local` portables (`.cmd` + PATHEXT, mayúsculas), `CORPFORGE_HOME` temporal, y **bug real**: `tar` GNU en Windows leía `C:\…` como `host:ruta` → `--force-local` | 14 pasan / 13 omitidos (antes 17 fallaban) |

Hallazgos: `assertSyncOperationsConfined` (guarda de seguridad) supone rutas POSIX a propósito, por lo que la sincronización de
sandbox remoto no funciona desde un host Windows (13 tests omitidos en Windows). Falta aislar `isolatePersonalConfig` también en
el carril ACP y activarlo en `setup.mjs` de la org. Siguen fallando en Windows muchos tests de codex/cursor/gemini/pi.

## 8. App de escritorio: instalador de Windows (2026-11-22)
- **Estado:** PR #31 (`worktree-desktop-installer` → `develop`, fork `corpforge/corpforge`), **sin fusionar**. La CI
  (`desktop-release.yml`, `windows-latest`) pasó en verde. Hecho: instalador NSIS, staging sin enlaces (`hoisted`), secreto JWT de los
  agentes en el primer arranque, rutas de más de 260 caracteres, progreso y botón de detalles en el instalador, autoactualización desde
  las GitHub Releases y el script `desktop/scripts/verify-installer.ps1`. Probado a mano: instalar, arrancar, UI, agentes de Claude (CLI) y
  OpenCode cerrando tareas, desinstalar sin restos y la actualización 0.0.1 → 0.0.2 con un origen local.
- **Hallazgos que no son del instalador (issues en el fork):** #32 el motor ACP de `claude_local` falla en Windows ("Raw agent command
  strings are not supported", se evita con `engine=cli`); #33 el setup de un agente no se puede terminar con las credenciales locales del
  CLI y el asistente no se puede cerrar. Además: Connectors muestra "API route not found" si no hay MCP público configurado, y los modelos
  gratuitos de OpenCode tienen un límite de uso que se agota con las pruebas.
- **Lecciones:**
  - `pnpm deploy` crea los paquetes inyectados como **hardlinks** de los originales: escribir en ellos modifica el repositorio (romper el
    enlace antes: `rm` y luego `write`).
  - pnpm 9 y pnpm 10 calculan **hashes distintos** para el mismo parche: el lock de `desktop/` se escribe con el pnpm del repo (9.15.4).
  - El archivo 7z del instalador **pierde los junctions** de pnpm y el extractor **omite en silencio** archivos con ruta > 260 caracteres.
    `makensis` (32 bits) también tiene ese límite: `desktop/.npmrc` acorta los nombres del almacén de pnpm.
  - `app.exit()` no emite el evento `quit`; `electron-updater` instala al salir en ese evento, así que la salida final usa `app.quit()`.
  - `-c.compression=…` por línea de comandos no surte efecto en esta versión de electron-builder: la compresión va en la config y las
    pruebas locales usan `ELECTRON_BUILDER_COMPRESSION_LEVEL=0`.
- **Pendiente / decisiones abiertas:**
  - Home y puerto propios para la versión instalada (hoy comparte el puerto 3100 y `~/.corpforge` con una instancia de desarrollo).
  - Firma de código (SmartScreen avisa y el actualizador solo comprueba el `sha512`).
  - Probar una actualización real a través de GitHub Releases y el clic en "Reiniciar para actualizar" (solo está cubierto por tests).
  - El actualizador toma la última release del repositorio: no debe haber otras releases que no sean de la app de escritorio.
  - Si se arregla #32, valorar el motor `cli` como valor por defecto en Windows.
