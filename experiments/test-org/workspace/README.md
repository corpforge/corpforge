# Workspace de la org de prueba

Carpetas de trabajo de la compañía de prueba `test` (antes repartidas en `D:\proyectos`).
La configuración de los agentes está en `../agents`; esto es solo el espacio de trabajo.
Todo el contenido generado se ignora en git; solo se versiona la estructura.

| Carpeta | Antes | Para qué |
| --- | --- | --- |
| `product/` | `test-software` | Producto de prueba "Cuentas Claras" (`docs`, `public`, `scripts`, `src`, `test`) |
| `worktrees/` | `wt-*`, `qa-tes*` | Worktrees git del producto, uno por ticket (`wt-TES-10`, ...) |
| `qa-scratch/` | `qa-scratch-*` | Sondas, logs, bases de datos y veredictos de QA, una subcarpeta por ticket |
| `data/` | `test-org-data`, `crewforge-lab-data` | `backups/` (copias de la base de datos), `oc-*` (OpenCode), `home/` aislado, `ids.json` |
| `video/` | `test-video` | Filial de vídeo: `assets`, `build`, `output`, `_review`, `guion.md` |
| `docs-content/` | `docs-content-v0.8` | Briefs y capturas de contenido |

## Montar la compañía

```sh
powershell -File experiments/test-org/start-dev.ps1   # API y UI en http://localhost:3100
node experiments/test-org/setup.mjs                   # en otra terminal; se puede repetir
```

`setup.mjs` aísla `product/` y `video/` del repositorio que los contiene: hace `git init` en cada uno y escribe
`.claude/settings.local.json` para que los agentes no carguen el `AGENTS.md` de Crewforge.
